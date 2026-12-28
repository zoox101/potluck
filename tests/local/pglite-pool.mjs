// A stand-in for pg.Pool backed by PGlite (Postgres inside Node), so the local tests run on a computer
// without a Postgres server: POTLUCK_PGLITE=1 npm run test:local (needs `npm install --no-save @electric-sql/pglite`).
// PGlite has a single connection, so callers take turns.
export async function pglitePool() {
  const { PGlite } = await import('@electric-sql/pglite');
  const { pgcrypto } = await import('@electric-sql/pglite/contrib/pgcrypto');
  const pg = await PGlite.create({ extensions: { pgcrypto }, parsers: { 20: (v) => v } }); // bigint as text, like node-postgres
  const run = async (sql, params) => (params?.length ? pg.query(sql, params) : (await pg.exec(sql)).at(-1) ?? { rows: [] });
  let last = Promise.resolve();
  const turn = () => { let release; const mine = last; last = new Promise((ok) => { release = ok; }); return mine.then(() => release); };
  return {
    async query(sql, params) { const release = await turn(); try { return await run(sql, params); } finally { release(); } },
    async connect() { const release = await turn(); return { query: run, release }; },
    end: () => pg.close(),
  };
}
