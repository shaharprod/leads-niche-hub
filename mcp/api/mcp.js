/** "מערכת ראדר" MCP connector. Read-only, stateless, holds no keys: it serves public data only. */
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

const HUB = "https://shaharprod.github.io/leads-niche-hub/";
const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"];
const NOISE = /עירי[יה]|ארנונה|אוניברסיט|מס הכנסה|ביטוח לאומי|משרד הפנים|מכבי|כללית|מאוחדת|לאומית/;
const CHAIN = /מכבי|לאומית|כללית|מאוחדת|קופת חולים|טיפת חלב|cofix|קופיקס|ארומה|aroma/i;
const UA = { "User-Agent": "maarechet-radar-mcp/1.0 (+https://shaharprod.github.io/leads-niche-hub/)" };
const enc = encodeURIComponent;
let cache = null, cachedAt = 0;

async function getData() {
  if (cache && Date.now() - cachedAt < 300_000) return cache;
  const r = await fetch(HUB + "radar/data.json", { headers: UA, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`The Radar data file returned HTTP ${r.status}. Try again in a minute.`);
  cache = await r.json(); cachedAt = Date.now(); return cache;
}
async function suggest(q) {
  const r = await fetch("https://suggestqueries.google.com/complete/search?client=firefox&hl=he&gl=il&oe=utf-8&q=" + enc(q), { headers: UA, signal: AbortSignal.timeout(7_000) });
  if (!r.ok) throw new Error("Google autocomplete returned HTTP " + r.status);
  return (JSON.parse(await r.text())[1] || []).map(s => String(s).trim());
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); })); }
const inCity = (s, c) => new RegExp("(^|\\s)[בלמ]?" + c + "(\\s|$)").test(s);
const about = (s, w) => w.split(/\s+/).filter(x => x.length > 2).every(x => s.includes(x.replace(/^(דרוש|דרושה|דרושים|דרושות)$/, "דרוש")));
const needOf = (d, id) => { const n = d.needs.find(x => x.id === id || x.he === id); if (!n) throw new Error("Unknown need. Valid ids: " + d.needs.map(x => x.id).join(", ")); return n; };
const cityOf = (d, name) => { const c = d.cities.find(x => x.n === name); if (!c) throw new Error("Unknown city. Valid names: " + d.cities.map(x => x.n).join(", ")); return c; };
const isOpen = x => !x.end || new Date(x.end + "T23:59:59+02:00") >= new Date();
const reply = o => ({ content: [{ type: "text", text: JSON.stringify(o, null, 1) }], structuredContent: o });
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const NEED = z.string().min(2).max(60).describe("Need id or Hebrew name from radar_list_needs, e.g. 'voicebot' or 'בוט מענה קולי'");

function createServer() {
  const server = new McpServer({ name: "maarechet-radar", title: "מערכת ראדר", version: "1.0.0" }, {
    instructions: "מערכת ראדר connects a need to the cities where people search for it, to businesses there, and to an outreach message. Usual order: radar_list_needs, radar_where_searched, radar_find_businesses, radar_open_requests. Answer in Hebrew. The city signal shows that a phrase is searched with a city name; it is not a search volume and never identifies who searched. Businesses are matched by type only; do not say that they searched. Never send messages; only draft them."
  });
  server.registerTool("radar_list_needs", { title: "רשימת הצרכים", description: "List the needs (services Shmulik sells) with the sign to look for, the insight, and the outreach message template for each.", inputSchema: z.strictObject({}), annotations: RO },
    async () => { const d = await getData(); return reply({ needs: d.needs.map(n => ({ id: n.id, name: n.he, sign: n.sign, insight: n.insight, city_words: n.cityWords, message: n.msg + "\n" + d.sign })) }); });

  server.registerTool("radar_where_searched", { title: "איפה מחפשים", description: "Find the Israeli cities where a need or a free Hebrew phrase is searched together with the city name, from Google autocomplete. Returns cities ranked by number of distinct phrases. Give need or word, not both. This is a signal, not a volume, and it does not identify people.",
    inputSchema: z.strictObject({ need: NEED.optional(), word: z.string().min(2).max(60).optional().describe("Free Hebrew phrase, e.g. 'דרושה מזכירה'") }), annotations: RO },
    async ({ need, word }) => {
      if (!need === !word) throw new Error("Give exactly one of: need, word.");
      const d = await getData(), words = need ? needOf(d, need).cityWords : [word], jobs = d.cities.flatMap(c => words.map(w => [c.n, w])), hit = {}; let ok = 0;
      await pool(jobs, 12, async ([c, w]) => { try { const r = await suggest(w + " " + c); ok++; for (const s of r) if (inCity(s, c) && about(s, w) && !NOISE.test(s)) (hit[c] ??= new Set()).add(s); } catch { } });
      const snap = need && ok < jobs.length ? needOf(d, need).snap : null;
      if (snap) for (const [c, l] of Object.entries(snap)) for (const s of l) (hit[c] ??= new Set()).add(s);
      if (!ok && !snap) throw new Error("Google autocomplete did not answer. Try again in a minute.");
      const cities = Object.entries(hit).map(([city, s]) => ({ city, phrases: [...s] })).sort((a, b) => b.phrases.length - a.phrases.length);
      return reply({ words_checked: words, cities_checked: d.cities.length, failed_requests: jobs.length - ok, saved_scan_added: snap ? d.snapAt : null, cities, map: HUB + "radar/?" + (need ? "need=" + enc(needOf(d, need).id) : "word=" + enc(word)), google_trends: "https://trends.google.com/trends/explore?geo=IL&hl=iw&q=" + enc(words[0]) });
    });

  server.registerTool("radar_find_businesses", { title: "עסקים מתאימים בעיר", description: "Find independent businesses in a city whose type fits a need, from OpenStreetMap (chains are filtered out, coverage is partial). Returns name, type, public business phone, website, address and links to Google Maps and Leads Radar.",
    inputSchema: z.strictObject({ need: NEED, city: z.string().min(2).max(40).describe("Hebrew city name, e.g. 'מודיעין'"), limit: z.number().int().min(1).max(60).default(20) }), annotations: RO },
    async ({ need, city, limit }) => {
      const d = await getData(), n = needOf(d, need), c = cityOf(d, city), keys = ["amenity", "shop", "office", "healthcare"];
      const q = `[out:json][timeout:20];(${keys.map(k => `nwr(around:4000,${c.lat},${c.lng})["name"]["${k}"~"^(${n.types.join("|")})$"];`).join("")});out center tags 200;`; let els;
      for (const ep of OVERPASS) { try { const r = await fetch(ep, { method: "POST", headers: { ...UA, "Content-Type": "application/x-www-form-urlencoded" }, body: "data=" + enc(q), signal: AbortSignal.timeout(16_000) }); if (r.ok) { els = (await r.json()).elements; break; } } catch { } }
      if (!els) throw new Error("The free business database is busy. Try again in a minute, or open " + HUB + "leads-radar/?kw=" + enc(n.kw));
      const seen = new Set(), all = els.filter(e => !e.tags.brand).map(e => { const t = e.tags, name = t["name:he"] || t.name; return { name, type: d.types[keys.map(k => t[k]).find(x => n.types.includes(x))] || "", phone: t.phone || t["contact:phone"] || "", website: t.website || t["contact:website"] || "", address: [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(" "), google_maps: "https://www.google.com/maps/search/?api=1&query=" + enc(name + " " + city), leads_radar: HUB + "leads-radar/?kw=" + enc(name) }; }).filter(b => !CHAIN.test(b.name) && !seen.has(b.name) && seen.add(b.name)).sort((a, b) => !!b.phone - !!a.phone);
      return reply({ need: n.he, city, total: all.length, insight: n.insight, message_template: n.msg + "\n" + d.sign, businesses: all.slice(0, limit), map: `${HUB}radar/?need=${n.id}&city=${enc(city)}` });
    });

  server.registerTool("radar_open_requests", { title: "בקשות פתוחות", description: "List saved public requests (freelance projects, tenders, jobs) from people who asked for a need. Expired ones are hidden. The list is updated by hand; checked_on says when.", inputSchema: z.strictObject({ need: NEED.optional() }), annotations: RO },
    async ({ need }) => { const d = await getData(), id = need && needOf(d, need).id; return reply({ checked_on: d.checked, requests: d.found.filter(x => (!id || x.n.includes(id)) && isOpen(x)).map(x => ({ title: x.t, source: x.src, url: x.u, published: x.pub, closes: x.end, pay: x.pay, note: x.note, needs: x.n })) }); });

  server.registerTool("radar_search_phrases", { title: "מה מקלידים בגוגל", description: "Return live Google autocomplete phrases in Hebrew for a word, to learn how people phrase a need.", inputSchema: z.strictObject({ word: z.string().min(2).max(60) }), annotations: RO },
    async ({ word }) => { const out = new Set(); let ok = 0; await pool([word, word + " מחיר", word + " לעסק", "מחפש " + word, "כמה עולה " + word], 5, async q => { try { (await suggest(q)).forEach(s => out.add(s)); ok++; } catch { } }); if (!ok) throw new Error("Google autocomplete did not answer. Try again in a minute."); return reply({ word, phrases: [...out], niche_hunter: `${HUB}niche-hunter/?seed=${enc(word)}&auto=1` }); });

  server.registerTool("radar_links", { title: "קישורים לכל הרדארים", description: "Return links to every page of the Radar System, pre-filled with a need and city when given.", inputSchema: z.strictObject({ need: NEED.optional(), city: z.string().max(40).optional() }), annotations: { ...RO, openWorldHint: false } },
    async ({ need, city }) => { const d = await getData(), n = need && needOf(d, need), c = city && cityOf(d, city), w = n ? n.q[0] : "";
      return reply({ system: HUB + "radar/" + (n ? `?need=${n.id}${c ? "&city=" + enc(c.n) : ""}` : ""), leads_radar: HUB + "leads-radar/" + (n ? "?kw=" + enc(n.kw) : ""), needs_map: HUB + "needs-map/" + (n ? `?need=${n.id}&kw=${enc(n.kw)}${c ? `&lat=${c.lat}&lng=${c.lng}&addr=${enc(c.n)}` : ""}` : ""), pain_map: HUB + "niche-hunter/#pmHome", niche_hunter: HUB + "niche-hunter/" + (w ? `?seed=${enc(w)}&auto=1` : ""), hub: HUB, guide: HUB + "guide.html", google_trends: "https://trends.google.com/trends/explore?geo=IL&hl=iw" + (n ? "&q=" + enc(n.cityWords[0]) : ""), keyword_planner: "https://ads.google.com/aw/keywordplanner/home", google_alerts: "https://www.google.com/alerts?hl=iw", search_console: "https://search.google.com/search-console/performance/search-analytics" }); });
  return server;
}
const handler = createMcpHandler(createServer);
export default { fetch: req => handler.fetch(req) };
