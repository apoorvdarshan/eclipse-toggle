/** Registry of tweakable parameters; the debug module (?debug) renders them with lil-gui. */
export interface TweakEntry {
  /** Folder name, usually the module name. Use "a/b" for a nested folder. */
  folder: string;
  /** Object that holds the property, e.g. material.uniforms.uSheen or a plain settings object. */
  target: object;
  /** Property name on target, e.g. 'value'. */
  key: string;
  label?: string;
  min?: number;
  max?: number;
  step?: number;
  /** Treat as colour (THREE.Color or hex number/string). */
  color?: boolean;
  /** Dropdown: list of values, or { label: value }. */
  options?: readonly (string | number | boolean)[] | Readonly<Record<string, string | number | boolean>>;
  /** Live read-only readout (displayed, refreshed every frame, never edited). */
  readonly?: boolean;
  /** The value is also changed by code: refresh the control every frame. */
  listen?: boolean;
  onChange?: (value: unknown) => void;
}

/** JSON-friendly tweak value: colours as sRGB '#rrggbb', vectors as arrays. */
export type TweakValue = number | boolean | string | number[];
/** folder → label → value. */
export type TweakSnapshot = Record<string, Record<string, TweakValue>>;

export interface Tweaks {
  readonly list: TweakEntry[];
  /** Register an entry; returns a function that removes it again (call it from Module.dispose). */
  add(entry: TweakEntry): () => void;
  /** Subscribe to entries added later (e.g. by modules created after the panel). */
  onAdd(cb: (entry: TweakEntry) => void): () => void;
  remove(entry: TweakEntry): void;
  onRemove(cb: (entry: TweakEntry) => void): () => void;
  /** Stable, unique id: "folder/label". */
  id(entry: TweakEntry): string;
  /** Current value in JSON-friendly form (undefined if the property is not a supported type). */
  get(entry: TweakEntry): TweakValue | undefined;
  /** Set from a JSON-friendly value (handles THREE.Color and vectors), then call onChange. Returns success. */
  set(entry: TweakEntry, value: TweakValue): boolean;
  /** Every value, grouped by folder → label (what the debug panel's "Copy settings" exports). */
  snapshot(): TweakSnapshot;
  /**
   * Apply a snapshot produced by snapshot(); unknown keys are ignored and unchanged values are skipped (no onChange).
   * Returns the number of values matched.
   */
  apply(snap: TweakSnapshot): number;
}

type Rec = Record<string, unknown>;
interface ColorLike {
  isColor: true;
  getHexString(): string;
  set(v: string | number): unknown;
}
interface VectorLike {
  x: number;
  y: number;
  z?: number;
  w?: number;
}

const isColorLike = (v: unknown): v is ColorLike =>
  typeof v === 'object' && v !== null && (v as Rec).isColor === true && typeof (v as Rec).getHexString === 'function';
const isVectorLike = (v: unknown): v is VectorLike =>
  typeof v === 'object' && v !== null && typeof (v as Rec).x === 'number' && typeof (v as Rec).y === 'number';
const VEC_KEYS = ['x', 'y', 'z', 'w'] as const;

function hexToInt(s: string): number | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(s.trim());
  return m ? parseInt(m[1], 16) : null;
}

export function createTweaks(): Tweaks {
  const list: TweakEntry[] = [];
  const ids = new Map<TweakEntry, string>();
  const addSubs = new Set<(entry: TweakEntry) => void>();
  const removeSubs = new Set<(entry: TweakEntry) => void>();

  const makeId = (entry: TweakEntry): string => {
    const base = `${entry.folder}/${entry.label ?? entry.key}`;
    const taken = new Set(ids.values());
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) if (!taken.has(`${base} #${i}`)) return `${base} #${i}`;
  };

  const api: Tweaks = {
    list,
    add(entry) {
      if (ids.has(entry)) return () => api.remove(entry);
      ids.set(entry, makeId(entry));
      list.push(entry);
      for (const s of addSubs) s(entry);
      return () => api.remove(entry);
    },
    onAdd(cb) {
      addSubs.add(cb);
      return () => {
        addSubs.delete(cb);
      };
    },
    remove(entry) {
      const i = list.indexOf(entry);
      if (i < 0) return;
      list.splice(i, 1);
      ids.delete(entry);
      for (const s of removeSubs) s(entry);
    },
    onRemove(cb) {
      removeSubs.add(cb);
      return () => {
        removeSubs.delete(cb);
      };
    },
    id(entry) {
      return ids.get(entry) ?? `${entry.folder}/${entry.label ?? entry.key}`;
    },
    get(entry) {
      const v = (entry.target as Rec)[entry.key];
      if (typeof v === 'number') {
        if (entry.color) return `#${(v & 0xffffff).toString(16).padStart(6, '0')}`;
        return Number.isFinite(v) ? v : undefined;
      }
      if (typeof v === 'boolean' || typeof v === 'string') return v;
      if (isColorLike(v)) return `#${v.getHexString()}`;
      if (isVectorLike(v)) {
        const out: number[] = [];
        for (const k of VEC_KEYS) if (typeof (v as unknown as Rec)[k] === 'number') out.push((v as unknown as Rec)[k] as number);
        return out;
      }
      return undefined;
    },
    set(entry, value) {
      const t = entry.target as Rec;
      const cur = t[entry.key];
      let ok = false;
      if (isColorLike(cur)) {
        if (typeof value === 'string' || typeof value === 'number') {
          cur.set(value);
          ok = true;
        }
      } else if (isVectorLike(cur)) {
        if (Array.isArray(value)) {
          const v = cur as unknown as Rec;
          VEC_KEYS.forEach((k, i) => {
            if (typeof v[k] === 'number' && Number.isFinite(value[i])) v[k] = value[i];
          });
          ok = true;
        }
      } else if (typeof cur === 'number') {
        const n = typeof value === 'string' && entry.color ? hexToInt(value) : Number(value);
        if (n !== null && Number.isFinite(n)) {
          t[entry.key] = n;
          ok = true;
        }
      } else if (typeof cur === 'boolean') {
        t[entry.key] = Boolean(value);
        ok = true;
      } else if (typeof cur === 'string') {
        t[entry.key] = String(value);
        ok = true;
      }
      if (ok) entry.onChange?.(t[entry.key]);
      return ok;
    },
    snapshot() {
      const snap: TweakSnapshot = {};
      for (const e of list) {
        if (e.readonly) continue;
        const v = api.get(e);
        if (v === undefined) continue;
        const id = api.id(e);
        const label = id.slice(e.folder.length + 1);
        (snap[e.folder] ??= {})[label] = v;
      }
      return snap;
    },
    apply(snap) {
      let n = 0;
      if (!snap || typeof snap !== 'object') return 0;
      for (const e of list) {
        if (e.readonly) continue;
        const folder = snap[e.folder];
        if (!folder || typeof folder !== 'object') continue;
        const label = api.id(e).slice(e.folder.length + 1);
        if (!(label in folder)) continue;
        const next = folder[label];
        // Unchanged values are skipped (no onChange side effects, idempotent round trips) but still count as applied.
        if (JSON.stringify(api.get(e)) === JSON.stringify(next)) n++;
        else if (api.set(e, next)) n++;
      }
      return n;
    },
  };
  return api;
}