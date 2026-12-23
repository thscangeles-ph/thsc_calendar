// An in-memory database for the demo and the tests.
export async function openMemory() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = await PGlite.create();
  const using = (client) => async (sql, params) => (params ? (await client.query(sql, params)).rows : (await client.exec(sql)).at(-1)?.rows);
  return { query: using(db), write: (fn) => db.transaction((tx) => fn(using(tx))), close: () => db.close() };
}
