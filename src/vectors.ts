// Notes' vectors, the way recall compares them, and a way to set two embedding models side by side on the same notes.
//
// When the model memory is embedded with changes (memory.ts, switchEmbedder), every note has a vector from both for a
// moment. That's the chance to measure, on his own notes, whether the new model sees them the way the old one did
// (does each note keep its neighbours?) and whether its similarities sit on the same scale (the lines recall.ts
// draws, like "two notes mean nearly the same from 0.42 up", were measured with the old one).
//
// What was found when the small model the native core reads (all-MiniLM-L6-v2) was set beside the one Ollama served
// (qwen3-embedding:0.6b), on a hundred made-up assistant notes and 128 things he might say: once what all notes have
// in common is taken out (centered, below), the two put pairs of notes at the same similarities to within 0.03 all
// the way up, restated facts sit above 0.93 in both, and the real recall found the right note for 97 of 106 asks with
// the small model against 99 with the big one, firing on fewer wrong notes. So the lines are read as they are for
// both, and the switch only measures and reports. If a later model's scale is off, this is where it will show.
//
// All plain arithmetic: nothing here calls a model.

export function unit(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

export function dot(a: Float32Array, b: Float32Array): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}

/**
 * Notes' vectors made ready to compare: each at unit length, then with what they all have in common taken out (so one
 * busy subject doesn't sit near the top of everything), at unit length again. A note with no vector, or one of another
 * length, stays null. `mean` is what was taken out: an ask's vector has the same taken out before it's compared.
 */
export function centered(embeddings: (number[] | null | undefined)[], dims: number): { mean: Float32Array | null; raw: (Float32Array | null)[]; vecs: (Float32Array | null)[] } {
  const raw = embeddings.map((e) => (dims && e?.length === dims ? unit(Float32Array.from(e)) : null));
  const withVec = raw.filter(Boolean) as Float32Array[];
  let mean: Float32Array | null = null;
  if (withVec.length) {
    mean = new Float32Array(dims);
    for (const v of withVec) for (let i = 0; i < dims; i++) mean[i] += v[i];
    // With only a handful of notes the average says little about notes in general, so less of it is taken out.
    const share = 1 / (withVec.length + 2);
    for (let i = 0; i < dims; i++) mean[i] *= share;
  }
  const vecs = raw.map((v) => {
    if (!v || !mean) return null;
    const c = new Float32Array(dims);
    for (let i = 0; i < dims; i++) c[i] = v[i] - mean[i];
    return unit(c);
  });
  return { mean, raw, vecs };
}

/** The commonest vector length among these notes (a note embedded by something else can't be compared with the rest). */
export function commonDims(embeddings: (number[] | null | undefined)[]): number {
  const lengths = new Map<number, number>();
  for (const e of embeddings) if (e?.length) lengths.set(e.length, (lengths.get(e.length) ?? 0) + 1);
  return [...lengths.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
}

/** Every pair's similarity among these vectors (nulls skipped), capped at about `max` pairs by taking every k-th note. */
export function pairSims(vecs: (Float32Array | null)[], max = 200_000): Float64Array {
  let have = vecs.filter(Boolean) as Float32Array[];
  // n notes make n(n-1)/2 pairs: past ~630 notes, thin them evenly rather than measure every pair.
  const most = Math.floor((1 + Math.sqrt(1 + 8 * max)) / 2);
  if (have.length > most) {
    const step = have.length / most;
    have = Array.from({ length: most }, (_, i) => have[Math.floor(i * step)]);
  }
  const out = new Float64Array((have.length * (have.length - 1)) / 2);
  let k = 0;
  for (let i = 0; i < have.length; i++) for (let j = i + 1; j < have.length; j++) out[k++] = dot(have[i], have[j]);
  return out;
}

export type SideBySide = {
  notes: number;
  /** Of each note's five nearest neighbours under the old model, the share that are also among its five nearest under the new one (0 to 1). */
  neighbours: number;
  /** The share of notes whose single nearest neighbour is the same under both. */
  nearest: number;
  /** How similar the closest pairs of notes are under each model, [old, new]: the 98th and 99.5th percentile of all pairs. On the same scale, these match. */
  p98: [number, number];
  p995: [number, number];
};

/** How alike two models see the same notes: for each note, do its nearest neighbours agree? `a` and `b` line up by note. */
export function sideBySide(a: (Float32Array | null)[], b: (Float32Array | null)[], k = 5): SideBySide {
  const idx = a.map((v, i) => (v && b[i] ? i : -1)).filter((i) => i >= 0);
  const n = idx.length;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const only = (vecs: (Float32Array | null)[]) => vecs.map((v, i) => (a[i] && b[i] ? v : null));
  const place = (sims: Float64Array, p: number) => (sims.length ? r2(sims.sort()[Math.floor(p * (sims.length - 1))]) : 0);
  const [pa, pb] = [pairSims(only(a)), pairSims(only(b))];
  const scale = { p98: [place(pa, 0.98), place(pb, 0.98)] as [number, number], p995: [place(pa, 0.995), place(pb, 0.995)] as [number, number] };
  if (n < k + 2) return { notes: n, neighbours: 0, nearest: 0, ...scale };
  const top = (vecs: (Float32Array | null)[], i: number): number[] => {
    const me = vecs[i] as Float32Array;
    return idx
      .filter((j) => j !== i)
      .map((j) => ({ j, s: dot(me, vecs[j] as Float32Array) }))
      .sort((p, q) => q.s - p.s)
      .slice(0, k)
      .map((p) => p.j);
  };
  let shared = 0;
  let same = 0;
  for (const i of idx) {
    const ta = top(a, i);
    const tb = top(b, i);
    const set = new Set(tb);
    shared += ta.filter((j) => set.has(j)).length / k;
    if (ta[0] === tb[0]) same++;
  }
  return { notes: n, neighbours: r2(shared / n), nearest: r2(same / n), ...scale };
}

/**
 * Two models on the same notes: `old` and `neu` are the notes' vectors under each, lined up (a note missing from
 * either is left out). Null: nothing to compare.
 */
export function compare(old: (number[] | null | undefined)[], neu: (number[] | null | undefined)[]): SideBySide | null {
  const both = old.map((o, i) => Boolean(o?.length && neu[i]?.length));
  const o = old.map((v, i) => (both[i] ? v : null));
  const n = neu.map((v, i) => (both[i] ? v : null));
  const od = commonDims(o);
  const nd = commonDims(n);
  if (!od || !nd) return null;
  return sideBySide(centered(o, od).vecs, centered(n, nd).vecs);
}
