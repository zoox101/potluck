// Rows as an app asked for them. `select` is web/local.js's, word for word (a test compares them), so that db.rows gives
// a function what it gives a page. A function that is deployed can't share a file with the site.
// deno-lint-ignore-file
type Row = Record<string, any>;
const list = (v: any): any[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

export function select(rows: Row[], { where, startsWith, latest, sort, limit }: any = {}): Row[] {
  let out = rows;
  for (const [column, want] of Object.entries(startsWith ?? {})) {
    const starts = list(want).map(String);
    out = out.filter((r) => typeof r[column] === 'string' && starts.some((s) => r[column].startsWith(s)));
  }
  for (const [column, want] of Object.entries(where ?? {})) {
    const wanted = new Set((Array.isArray(want) ? want : [want]).map((v) => v ?? null));
    out = out.filter((r) => wanted.has(r[column] ?? null));
  }
  if (latest) {
    const columns = list(latest), newest = new Map();
    for (const r of out) {
      const key = JSON.stringify(columns.map((c) => r[c] ?? null)), other = newest.get(key);
      if (!other || r.id > other.id) newest.set(key, r);
    }
    out = [...newest.values()];
  }
  const order = [...list(sort), 'id'].map((s) => (s[0] === '-' ? [s.slice(1), -1] : [s, 1]));
  out = [...out].sort((a, b) => {
    for (const [c, way] of order) {
      const x = a[c] ?? null, y = b[c] ?? null;
      if (x === y) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      if (x < y) return -way;
      if (x > y) return way;
    }
    return 0;
  });
  return limit === undefined ? out : out.slice(0, limit);
}

export function pick(rows: Row[], columns?: string | string[]) {
  if (!columns) return rows;
  const value = (row: Row, column: string) => column.split('.').reduce((v: any, part) => v?.[part], row) ?? null; // 'photos.0': into jsonb
  return rows.map((r) => Object.fromEntries(['id', ...list(columns)].map((c) => [c, value(r, c)])));
}
