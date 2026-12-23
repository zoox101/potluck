# One-time: turn the pages written for SQL on the device (until December 2026) into db.live/db.rows pages.
# Usage: python3 scripts/plain-rows-pages.py <folder of <page name>.html> <output folder>
# Every edit must match exactly once, so it stops if a page has changed since. Delete this once they're published.
import re, sys
def ed(name,rs):
    h=open(f'{sys.argv[1]}/{name}.html').read()
    for a,b in rs:
        if callable(a): h=a(h);continue
        assert h.count(a)==1,(name,h.count(a),a[:120]);h=h.replace(a,b)
    assert not re.search(r'db\.query\(|app\.users|keepScreen',h),name
    open(f'{sys.argv[2]}/{name}.html','w').write(h)
def cut(start,end,new):
    def f(h):
        i=h.index(start);j=h.index(end,i);return h[:i]+new+h[j:]
    return f
ed('Taiwan Route',[
 (cut("let loadedAll = false; // every query","  TR = Object.fromEntries(trows","""let data = null, vietnamese = null; // the rows as last loaded; the trip's text in Vietnamese, once it's asked for
const newest = (rows, keyOf) => [...new Map(rows.map((r) => [keyOf(r), r])).values()]; // rows come oldest first
async function load(fresh = data) {
  if (!fresh) return;
  data = fresh;
  if (LANG === "vi") vietnamese ||= await db.rows("will.taiwan_translations", {where: {lang: "vi"}}).catch(() => null);
  const {schedule: rows, votes: vrows, added, hotels: hrows, weather: wrows0, forecast: frows, packing: prows, places, people} = data;
  const trows = LANG === "vi" ? vietnamese || [] : [];
  // Places added by an older Taiwan Together that hasn't moved them to will.taiwan_places yet
  const crows = newest(added.filter((r) => Date.parse(r.created_at) > 1797144878802), (r) => r.key);
"""),None),
 ("forecastRows.map((r) => Number(r.ts) || 0)","forecastRows.map((r) => Date.parse(r.updated_at) || 0)"),
 ("\n  if (!openedOnToday) homeSel = sel;",""),
 ("  if (toToday) { sel = first; needFit = true; }\n  render();\n","""  if (toToday) { sel = first; needFit = true; }
  // The first time, draw only what's on screen (the header and two days), then the rest right after it has been shown.
  drawFrom = drawn || startAt || !days.length ? null : Math.max(first, 0);
  render();
  if (drawFrom !== null) requestAnimationFrame(() => setTimeout(drawRest));
  drawFrom = null;
  if (days.length) drawn = true;
"""),
 ("function render() {\n","""let drawn = false, drawFrom = null;
function drawRest() {
  if (document.querySelectorAll("#days .day").length === days.length && $("hotels").innerHTML) return; // drawn again since
  const top = () => document.querySelector("#days .day.on")?.getBoundingClientRect().top;
  const before = top();
  render();
  const after = top();
  if (before !== undefined && after !== undefined && after !== before) scrollBy({top: after - before, behavior: "instant"}); // the same day stays where it is
}
function render() {
"""),
 ("""$("days").innerHTML = days.map(dayCard).join("");
""","""$("days").innerHTML = (drawFrom === null ? days : days.slice(drawFrom, drawFrom + 2)).map(dayCard).join("");
  if (drawFrom !== null) return;
"""),
 ("  const ph = (r.photos || [])[0];\n","  const ph = r[\"photos.0\"];\n"),
 ("(votes[id] ||= {})[r.username] = v;","(votes[id] ||= {})[r._by] = v;"),
 (cut("  // Potluck shows a picture of this the next time","}\n",""),None),
("let homeSel = null; // the day the page opens on\n",""),
 ("    await load();\n  } catch (e) {\n    console.warn(\"[route] weather update","  } catch (e) {\n    console.warn(\"[route] weather update"),
 (cut('db.subscribe("will.taiwan_schedule", refresh);',"</script>","""db.live({
  schedule: ["will.taiwan_schedule", {latest: "day", sort: "day"}],
  votes: ["will.taiwan_together_records", {startsWith: {key: "vote:wishlist:"}, latest: ["key", "owned_by"], columns: ["key", "value", "deleted", "_by"]}],
  added: ["will.taiwan_together_records", {startsWith: {key: "custom:"}, columns: ["key", "value", "deleted", "created_at"]}],
  hotels: ["kevin.taiwan_hotels", {sort: "check_in"}],
  weather: ["kevin.taiwan_weather", {sort: "day"}],
  forecast: ["will.taiwan_forecast", {sort: "day"}], // newer, with air quality; any member can update it. A day here replaces Kevin's original.
  packing: ["kevin.taiwan_packing", {sort: "sort_order"}],
  places: ["will.taiwan_places", {sort: ["sort_order", "place_id"], columns: ["place_id", "added_by", "wiki", "photos.0",
    "display_name", "name", "chinese", "city", "area", "description", "cost", "caution", "source_url", "duration", "category", "maps_name", "lat", "lng"]}],
  people: ["will.taiwan_travelers", {sort: ["sort_order", "username"]}],
}, load);
db.subscribe("will.taiwan_translations", () => { vietnamese = null; load(); });
"""),None),
 (cut("let refreshTimer;\n","// The EN | VI switch",""),None),
])
ed('Palace Museum Guide',[(cut("await db.query(`select id, slug",";\n","await db.rows(T, { sort: 'sort_order' })"),None)])
ed('Split the Bill',[("await db.query(`select distinct on (key) key, value from ${TABLE} order by key, id desc`)","await db.rows(TABLE, { latest: 'key', sort: 'key' })")])
ed('Taiwan Wiki',[("await db.query('select en, vi, pos, forms, rank from will.vi_vocab order by rank, id')","await db.rows('will.vi_vocab', { sort: 'rank' })")])
ed('Oahu House Hunt',[("await db.query(`select r.*, u.username from ${TABLE} r join app.users u on u.id=r.owned_by`)","(await db.rows(TABLE)).map(r=>({...r,username:r._by}))")])
ed('Nearby Options (test)',[("await db.query('select * from will.taiwan_schedule order by day, id')","await db.rows('will.taiwan_schedule', { sort: 'day' })"),
 ('''await db.query("select key, value from will.taiwan_together_records where key like 'custom:%' and (deleted is false or deleted is null)")''',"(await db.rows('will.taiwan_together_records', { where: { deleted: [false, null] } })).filter((r) => r.key.startsWith('custom:'))")])
ed('Table Viewer',[(cut("      const name = t.table.split('.').map(ident)","      render(rows);","""      const all = await db.rows(t.table, { sort: (state.desc ? '-' : '') + state.sort });
      if (state.table !== t) return;
      const find = state.filter.toLowerCase();
      const found = find ? all.filter((r) => t.columns.some((c) => r[c.name] != null && show(r[c.name]).toLowerCase().includes(find))) : all;
      state.total = found.length;
      const rows = found.slice(state.page * PAGE, (state.page + 1) * PAGE);
"""),None),
 ("    const ident = (s) => '\"' + s.replace(/\"/g, '\"\"') + '\"';\n","    const show = (v) => (typeof v === 'object' ? JSON.stringify(v) : String(v));\n"),
 ("      else if (typeof v === 'object') td.textContent = JSON.stringify(v);\n      else { td.textContent = String(v);","      else { td.textContent = show(v);")])
ed('Reader',[(cut("await db.query(`select s.id, s.prefs",";\n","await db.rows(S, { where: { _by: me }, sort: '-id', limit: 1 })"),None),
 (cut("await db.query(`select d.id, d.title",";\n","await db.rows(T, { sort: ['sort_order', 'title'] })"),None),
 (cut("await db.query(`select p.id, p.doc_id",";\n","await db.rows(P, { where: { _by: me } })"),None),
 ("await db.query(`select doc_id, path, bytes, duration, marks, text_hash from ${A}`)","await db.rows(A)"),("d.username !== me","d._by !== me")])
ed('Taiwan Together',[
 ("db.query(`select * from ${PLACES_TABLE} where added_by is null order by sort_order, place_id`)",'db.rows(PLACES_TABLE, { where: { added_by: null }, sort: ["sort_order", "place_id"] })'),
 ("db.query(`select username, color from ${TRAVELERS_TABLE} order by sort_order, username`)",'db.rows(TRAVELERS_TABLE, { sort: ["sort_order", "username"] })'),
 ("    place.addedBy = row.added_by;\n","    place.addedBy = row.added_by;\n    place.tags ||= []; // places added through the API can lack them\n"),
 (cut("  const [rows, added] = await Promise.all([db.query(`","  const records = {};","""  const [saved, places] = await Promise.all([db.rows(RECORDS_TABLE), db.rows(PLACES_TABLE, { sort: "place_id" })]); // oldest first
  const added = places.filter((row) => row.added_by != null);
  const author = new Map(); // key -> who saved it first
  const newest = new Map();
  for (const row of saved) {
    if (!author.has(row.key)) author.set(row.key, row.owned_by);
    if (/^(custom|comment):/.test(row.key) && row.owned_by !== author.get(row.key)) continue;
    newest.set(PER_PERSON.test(row.key) ? row.key + "|" + row.owned_by : row.key, row);
  }
  const rows = [...newest.values()];
"""),None),
 ("Number(row.ts) <= RECORDS_MOVED_AT","Date.parse(row.created_at) <= RECORDS_MOVED_AT"),
 (lambda h:h.replace('versions["custom:" + row.place_id] = Number(row.ts);','versions["custom:" + row.place_id] = Date.parse(row.updated_at);').replace('versions[key] = Number(row.ts);','versions[key] = Date.parse(row.created_at);').replace('row.owner','row._by'),None),
])
