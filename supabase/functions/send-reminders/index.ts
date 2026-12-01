// The Algorhythm: reminder emails.
//
// Runs inside Supabase (an Edge Function). Once an hour a schedule calls it; it looks at who asked for a reminder
// at this hour, builds each person's email from the live data, and sends it through Resend.
//
// It also answers two small requests from the site:
//   POST  (logged-in member, {test:true})  -> sends that member one email right now
//   GET   ?unsub=<token>                   -> the one-click unsubscribe link in every email
//
// Secrets it needs (Supabase > Edge Functions > Secrets):
//   RESEND_API_KEY, MAIL_FROM (e.g. The Algorhythm <hello@thealgorhythm.org>), CRON_SECRET (any long random string),
//   SITE_URL (optional, defaults to https://thealgorhythm.org).  SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided.

const env = (k, d = "") => Deno.env.get(k) || d;
const SB = env("SUPABASE_URL").replace(/\/$/, "");
const KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const SITE = env("SITE_URL", "https://thealgorhythm.org").replace(/\/$/, "");
const FROM = env("MAIL_FROM");
const RESEND = env("RESEND_API_KEY");
const CRON = env("CRON_SECRET");
const DAY_START_UTC_HOUR = 9;          // a day starts at 6 AM Buenos Aires = 09:00 UTC
const WEEKLY_DAY = "Fri";              // weekly emails go out on Fridays so there is still time to vote
const SITE_NAME = "The Algorhythm";
const FALLBACK_TZ = "America/Argentina/Buenos_Aires";

// ---------- small helpers ----------
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const oneLine = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
const clip = (s, n) => { s = oneLine(s); return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dayKeyOf = (ms) => new Date(ms - DAY_START_UTC_HOUR * 3600e3).toISOString().slice(0, 10);
const addDays = (key, n) => new Date(Date.parse(key + "T00:00:00Z") + n * 86400e3).toISOString().slice(0, 10);
const plural = (n, one, many) => n + " " + (n === 1 ? one : many);

function localParts(now, tz) {
  const make = (zone) => new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23", weekday: "short" });
  let f;
  try { f = make(tz); } catch { try { f = make(FALLBACK_TZ); } catch { f = make("UTC"); } }
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { hour: parseInt(p.hour, 10) % 24, weekday: p.weekday };
}

// Is this person's email due right now?
function due(pref, now) {
  if (!pref || pref.pref === "never") return false;
  const lp = localParts(now, pref.tz);
  if (lp.hour !== pref.hour) return false;
  const last = pref.last_sent_at ? Date.parse(pref.last_sent_at) : 0;
  if (pref.pref === "daily") return now.getTime() - last > 20 * 3600e3;
  if (pref.pref === "weekly") return lp.weekday === WEEKLY_DAY && now.getTime() - last > 6 * 86400e3;
  return false;
}

// ---------- talking to Supabase ----------
async function rest(path) {
  const r = await fetch(SB + "/rest/v1" + path, { headers: { apikey: KEY, Authorization: "Bearer " + KEY } });
  if (!r.ok) throw new Error("Supabase " + path.split("?")[0] + ": " + (await r.text()).slice(0, 200));
  return r.json();
}
async function restPatch(path, body) {
  const r = await fetch(SB + "/rest/v1" + path, {
    method: "PATCH", headers: { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error("Supabase update: " + (await r.text()).slice(0, 200));
}
async function emailsById() {
  const out = {};
  for (let page = 1; page <= 20; page++) {
    const r = await fetch(SB + "/auth/v1/admin/users?page=" + page + "&per_page=200", { headers: { apikey: KEY, Authorization: "Bearer " + KEY } });
    if (!r.ok) throw new Error("Supabase users: " + (await r.text()).slice(0, 200));
    const j = await r.json();
    const list = j.users || [];
    for (const u of list) if (u.email) out[u.id] = u.email;
    if (list.length < 200) break;
  }
  return out;
}

// Everything the emails are made from, loaded once per run.
async function loadContext(now) {
  const today = dayKeyOf(now.getTime());
  const since = addDays(today, -8);
  const sinceIso = new Date(now.getTime() - 9 * 86400e3).toISOString();
  const [profiles, posts, reactions, comments, prompts, questions, votes] = await Promise.all([
    rest("/profiles?select=id,username,display_name,blocked,photos,created_at&limit=2000"),
    rest("/posts?select=id,day,user_id,author_name,title,caption,created_at&hidden=eq.false&day=gte." + since + "&limit=3000"),
    rest("/reactions?select=post_id&created_at=gte." + sinceIso + "&limit=20000"),
    rest("/comments?select=post_id,user_id,author_name,created_at&hidden=eq.false&created_at=gte." + sinceIso + "&limit=10000"),
    rest("/daily_prompts?select=day,prompt&day=eq." + today),
    rest("/questions?select=id,text,round_day&status=eq.candidate&limit=50").catch(() => []),
    rest("/question_votes?select=question_id,user_id&limit=5000").catch(() => [])
  ]);
  const ctx = { now, today, profiles: {}, posts, comments, question: (prompts[0] && prompts[0].prompt) || "", candidates: [], votesBy: {}, score: {} };
  for (const p of profiles) ctx.profiles[p.id] = p;
  for (const r of reactions) ctx.score[r.post_id] = (ctx.score[r.post_id] || 0) + 1;
  for (const c of comments) ctx.score[c.post_id] = (ctx.score[c.post_id] || 0) + 2;
  ctx.reactionCount = {}; ctx.commentCount = {};
  for (const r of reactions) ctx.reactionCount[r.post_id] = (ctx.reactionCount[r.post_id] || 0) + 1;
  for (const c of comments) ctx.commentCount[c.post_id] = (ctx.commentCount[c.post_id] || 0) + 1;
  ctx.candidates = (questions || []).filter((q) => q.round_day && q.round_day > today);
  const open = new Set(ctx.candidates.map((q) => q.id));
  for (const v of votes || []) if (open.has(v.question_id)) (ctx.votesBy[v.user_id] = ctx.votesBy[v.user_id] || new Set()).add(v.question_id);
  ctx.answeredToday = posts.filter((p) => p.day === today).length;
  return ctx;
}

// ---------- what goes in one person's email ----------
function contentFor(userId, ctx, pref) {
  const me = ctx.profiles[userId] || {};
  const today = ctx.today;
  const myDays = new Set(ctx.posts.filter((p) => p.user_id === userId).map((p) => p.day));
  const joined = me.created_at ? dayKeyOf(Date.parse(me.created_at)) : addDays(today, -7);
  const answeredToday = myDays.has(today);

  // days they missed in the last week (never today; today's answers stay hidden until they answer)
  const missedDays = [];
  for (let i = 1; i <= 7; i++) { const d = addDays(today, -i); if (d >= joined && !myDays.has(d)) missedDays.push(d); }

  // one or two answers from those days, the most talked-about first, at most one per day. No date, no question: a little mystery.
  const missedSet = new Set(missedDays);
  const best = {};
  for (const p of ctx.posts) {
    if (!missedSet.has(p.day) || p.user_id === userId) continue;
    const author = ctx.profiles[p.user_id];
    if (!author || author.blocked) continue;
    const s = ctx.score[p.id] || 0;
    if (!best[p.day] || s > best[p.day].s || (s === best[p.day].s && p.created_at < best[p.day].p.created_at)) best[p.day] = { s, p };
  }
  const picks = Object.values(best).sort((a, b) => b.s - a.s || (a.p.created_at < b.p.created_at ? 1 : -1)).slice(0, 2).map((x) => x.p);

  // anonymous vote: only if there is something this person hasn't rated yet
  const voted = ctx.votesBy[userId] || new Set();
  const toVote = ctx.candidates.filter((q) => !voted.has(q.id));

  // comments from others on their answers since the last email (or the last week)
  const mine = {}; for (const p of ctx.posts) if (p.user_id === userId) mine[p.id] = p;
  const cutoff = Math.max(pref && pref.last_sent_at ? Date.parse(pref.last_sent_at) : 0, ctx.now.getTime() - 7 * 86400e3);
  const newComments = ctx.comments.filter((c) => mine[c.post_id] && c.user_id !== userId && Date.parse(c.created_at) > cutoff);
  const commenters = [...new Set(newComments.map((c) => c.author_name).filter(Boolean))];
  const commentedPosts = [...new Set(newComments.map((c) => c.post_id))];

  const needsPhoto = !!(me.photos !== undefined && !(me.photos && me.photos.main));
  const othersToday = ctx.answeredToday - (answeredToday ? 1 : 0);
  return {
    today, question: ctx.question, answeredToday, othersToday, missedCount: missedDays.length, picks: picks.map((p) => ({
      title: p.title, caption: p.caption, author: p.author_name, reactions: ctx.reactionCount[p.id] || 0, comments: ctx.commentCount[p.id] || 0
    })),
    toVote: toVote.map((q) => q.text), commenters, commentedPosts: commentedPosts.length,
    commentedTitle: commentedPosts.length === 1 ? mine[commentedPosts[0]].title : "", needsPhoto
  };
}

// ---------- the email itself ----------
const S = {
  body: "margin:0;padding:0;background:#2b7f86;",
  win: "background:#c0c0c0;border:2px solid #404040;border-top-color:#ffffff;border-left-color:#ffffff;",
  tb: "background:#000080;color:#ffffff;font:bold 14px Arial,Helvetica,sans-serif;padding:5px 9px;",
  brand: "background:#fde98a;border:1px solid #b9a24a;padding:8px 12px;font:30px Georgia,serif;color:#c0392b;",
  lab: "font:11px 'Courier New',monospace;text-transform:uppercase;letter-spacing:1.5px;color:#444444;padding:18px 2px 5px;",
  q: "background:#fffbe0;border:2px solid #b9a24a;padding:12px 14px;font:20px/1.35 'Courier New',monospace;color:#111111;",
  btn: "display:inline-block;background:#c0c0c0;border:2px solid #404040;border-top-color:#ffffff;border-left-color:#ffffff;color:#000000;text-decoration:none;font:bold 15px Arial,Helvetica,sans-serif;padding:8px 16px;",
  go: "display:inline-block;background:#f5c518;border:2px solid #404040;border-top-color:#ffffff;border-left-color:#ffffff;color:#000000;text-decoration:none;font:bold 15px Arial,Helvetica,sans-serif;padding:8px 16px;",
  card: "background:#fff8dc;border:1px solid #b9a24a;padding:12px 14px;",
  ttl: "font:bold 22px Georgia,serif;margin:0 0 4px;color:#111111;",
  cap: "font:14px/1.4 Arial,Helvetica,sans-serif;margin:0 0 6px;color:#111111;",
  meta: "font:12px Arial,Helvetica,sans-serif;color:#555555;",
  vote: "background:#ffffff;border:1px solid #888888;padding:8px 10px;font:15px 'Courier New',monospace;color:#111111;",
  hint: "font:12px Arial,Helvetica,sans-serif;color:#333333;padding:6px 2px 0;",
  note: "background:#fffbe0;border:1px solid #c9b84a;padding:8px 10px;font:13px Arial,Helvetica,sans-serif;color:#111111;",
  foot: "font:12px/1.6 Arial,Helvetica,sans-serif;color:#e8f6f7;text-align:center;padding:14px 0 4px;"
};
const gap = '<div style="height:10px;line-height:10px;">&nbsp;</div>';

function render(c, who, links, prefLabel) {
  const dateLabel = new Date(Date.parse(c.today + "T12:00:00Z")).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  const parts = [];
  const text = [];

  parts.push('<div style="' + S.lab + '">' + (c.question ? "Today's question" : "Today") + "</div>");
  if (c.question) {
    parts.push('<div style="' + S.q + '">' + esc(c.question) + "</div>");
    text.push("TODAY'S QUESTION", c.question, "");
  } else {
    parts.push('<div style="' + S.q + '">A new question is waiting for you.</div>');
    text.push("A new question is waiting for you.", "");
  }
  if (!c.answeredToday) {
    parts.push('<div style="padding-top:10px;"><a href="' + esc(links.site) + '" style="' + S.go + '">Answer it &rarr;</a></div>');
    text.push("Answer it: " + links.site, "");
  }
  if (c.othersToday > 0) {
    const t = plural(c.othersToday, "friend has", "friends have") + " answered so far today.";
    parts.push('<div style="' + S.hint + '">' + esc(t) + "</div>"); text.push(t, "");
  }

  if (c.picks.length) {
    parts.push('<div style="' + S.lab + '">While you were away</div>');
    text.push("WHILE YOU WERE AWAY");
    c.picks.forEach((p, i) => {
      if (i) parts.push(gap);
      const cap = clip(p.caption, 150);
      const m = ["— " + p.author, p.reactions ? plural(p.reactions, "reaction", "reactions") : "", p.comments ? plural(p.comments, "comment", "comments") : ""].filter(Boolean).join(" · ");
      parts.push('<div style="' + S.card + '"><div style="' + S.ttl + '">' + esc(clip(p.title, 90)) + "</div>" +
        (cap ? '<div style="' + S.cap + '">' + esc(cap) + "</div>" : "") + '<div style="' + S.meta + '">' + esc(m) + "</div></div>");
      text.push(clip(p.title, 90) + (cap ? " - " + cap : "") + " (" + m + ")");
    });
    parts.push('<div style="padding-top:10px;"><a href="' + esc(links.site) + '" style="' + S.btn + '">Catch up on ' + esc(plural(c.missedCount, "missed day", "missed days")) + "</a></div>");
    parts.push('<div style="' + S.hint + '">Answer today\'s question, then open each day to see everyone\'s replies. The questions are a surprise.</div>');
    text.push("", "Catch up on " + plural(c.missedCount, "missed day", "missed days") + ": " + links.site, "");
  } else if (c.missedCount > 0) {
    parts.push('<div style="padding-top:12px;"><a href="' + esc(links.site) + '" style="' + S.btn + '">' + esc(plural(c.missedCount, "missed day", "missed days")) + " waiting for you</a></div>");
    text.push(plural(c.missedCount, "missed day", "missed days") + " waiting for you: " + links.site, "");
  }

  if (c.toVote.length) {
    parts.push('<div style="' + S.lab + '">Up for a vote &middot; closes Saturday night</div>');
    text.push("UP FOR A VOTE (closes Saturday night)");
    c.toVote.forEach((q, i) => { if (i) parts.push('<div style="height:6px;line-height:6px;">&nbsp;</div>'); parts.push('<div style="' + S.vote + '">' + esc((i + 1) + ". " + q) + "</div>"); text.push((i + 1) + ". " + q); });
    parts.push('<div style="' + S.hint + '">Votes are anonymous. The winner becomes Sunday\'s question.</div>');
    parts.push('<div style="padding-top:10px;"><a href="' + esc(links.vote) + '" style="' + S.btn + '">Cast your votes</a></div>');
    text.push("Votes are anonymous. Vote: " + links.vote, "");
  }

  const notes = [];
  if (c.commenters.length) {
    const names = c.commenters.length <= 2 ? c.commenters.join(" and ") : c.commenters.slice(0, 2).join(", ") + " and " + (c.commenters.length - 2) + " more";
    const on = c.commentedTitle ? 'your answer "' + clip(c.commentedTitle, 60) + '"' : plural(c.commentedPosts, "of your answers", "of your answers");
    notes.push({ html: "<b>" + esc(names) + "</b> commented on " + esc(on) + ". &nbsp;<a href=\"" + esc(links.site.replace(/\/$/, "") + "/#comments") + "\">Read them</a>", text: names + " commented on " + on + ": " + links.site.replace(/\/$/, "") + "/#comments" });
  }
  if (c.needsPhoto) notes.push({ html: "Add a photo so friends know who you are. &nbsp;<a href=\"" + esc(links.site.replace(/\/$/, "") + "/#photos") + "\">Add one</a>", text: "Add a photo so friends know who you are: " + links.site.replace(/\/$/, "") + "/#photos" });
  if (notes.length) {
    parts.push('<div style="' + S.lab + '">For you</div>');
    text.push("FOR YOU");
    notes.forEach((n, i) => { if (i) parts.push('<div style="height:6px;line-height:6px;">&nbsp;</div>'); parts.push('<div style="' + S.note + '">' + n.html + "</div>"); text.push(n.text); });
    text.push("");
  }

  const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(SITE_NAME) + '</title></head>' +
    '<body style="' + S.body + '"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#2b7f86;"><tr><td align="center" style="padding:18px 10px;">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;' + S.win + '"><tr><td style="' + S.tb + '">' + esc(SITE_NAME) + '</td></tr>' +
    '<tr><td style="padding:14px;"><div style="' + S.brand + '">' + esc(SITE_NAME) + ' <span style="float:right;font:12px \'Courier New\',monospace;color:#222222;padding-top:12px;">' + esc(dateLabel) + "</span></div>" +
    parts.join("") + "</td></tr></table>" +
    '<div style="' + S.foot + 'max-width:600px;">You asked for ' + esc(prefLabel) + ' reminders.<br><a href="' + esc(links.manage) + '" style="color:#ffffff;">Change how often</a> &middot; <a href="' + esc(links.unsub) + '" style="color:#ffffff;">Unsubscribe in one click</a></div>' +
    "</td></tr></table></body></html>";
  const plain = SITE_NAME + " - " + dateLabel + "\n\n" + text.join("\n").trim() + "\n\n--\nChange how often: " + links.manage + "\nUnsubscribe: " + links.unsub + "\n";
  const subject = oneLine(c.question || "A new question is waiting on " + SITE_NAME).slice(0, 150);
  return { subject, html, text: plain };
}

function buildEmail(userId, ctx, pref, opts = {}) {
  const c = contentFor(userId, ctx, pref);
  // Don't nag someone who has already answered today and has nothing new to see (unless they asked for a test).
  if (!opts.force && pref.pref === "daily" && c.answeredToday && !c.commenters.length && !c.toVote.length) return null;
  const links = {
    site: SITE + "/", vote: SITE + "/#questions", manage: SITE + "/#reminders",
    unsub: SB + "/functions/v1/send-reminders?unsub=" + pref.unsub_token
  };
  const out = render(c, null, links, pref.pref === "weekly" ? "weekly" : "daily");
  if (pref.pref === "weekly") out.subject = c.picks.length || c.toVote.length ? "What you missed this week on " + SITE_NAME : (c.question ? c.question : out.subject);
  return { ...out, links };
}

// ---------- sending ----------
async function sendMail(to, mail) {
  if (!RESEND || !FROM) throw new Error("RESEND_API_KEY and MAIL_FROM are not set.");
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: "Bearer " + RESEND, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM, to: [to], subject: mail.subject, html: mail.html, text: mail.text,
      headers: { "List-Unsubscribe": "<" + mail.links.unsub + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
    })
  });
  if (!r.ok) throw new Error("Resend " + r.status + ": " + (await r.text()).slice(0, 200));
}

async function runSchedule(now) {
  const prefs = await rest("/reminder_prefs?select=*&pref=neq.never&limit=1000");
  const dueNow = prefs.filter((p) => due(p, now));
  const result = { due: dueNow.length, sent: 0, skipped: 0, failed: [] };
  if (!dueNow.length) return result;
  const [ctx, emails] = await Promise.all([loadContext(now), emailsById()]);
  for (const pref of dueNow) {
    const prof = ctx.profiles[pref.user_id];
    const to = emails[pref.user_id];
    if (!prof || prof.blocked || !to) { result.skipped++; continue; }
    const mail = buildEmail(pref.user_id, ctx, pref);
    if (!mail) { result.skipped++; await restPatch("/reminder_prefs?user_id=eq." + pref.user_id, { last_sent_at: now.toISOString() }).catch(() => {}); continue; }
    try {
      await sendMail(to, mail);
      await restPatch("/reminder_prefs?user_id=eq." + pref.user_id, { last_sent_at: now.toISOString() });
      result.sent++;
    } catch (ex) { result.failed.push(String(ex.message || ex).slice(0, 160)); }
    await sleep(600);   // Resend allows about two sends a second
  }
  return result;
}

// ---------- the web part ----------
const CORS = { "Access-Control-Allow-Origin": SITE, "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const lastTest = new Map();

async function handler(req) {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // one-click unsubscribe (GET from the link, POST from mail apps)
  const tok = url.searchParams.get("unsub");
  if (tok) {
    const ok = /^[0-9a-f-]{36}$/i.test(tok);
    if (ok) await restPatch("/reminder_prefs?unsub_token=eq." + tok, { pref: "never", updated_at: new Date().toISOString() }).catch(() => {});
    const page = '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed</title>' +
      '<body style="font-family:Arial,sans-serif;background:#2b7f86;margin:0;padding:40px 16px"><div style="max-width:460px;margin:0 auto;background:#c0c0c0;border:2px solid #404040;padding:20px">' +
      "<h2 style=\"margin:0 0 10px\">" + (ok ? "You're unsubscribed." : "That link didn't work.") + "</h2><p>" +
      (ok ? "No more reminder emails. You can turn them back on any time from the Email reminders page on the site." : "Open the site and use the Email reminders page instead.") +
      '</p><p><a href="' + SITE + '/">Back to ' + SITE_NAME + "</a></p></div></body>";
    return new Response(page, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // the hourly schedule
  const secret = req.headers.get("x-cron-secret");
  if (secret) {
    if (!CRON || secret !== CRON) return json({ error: "no" }, 401);
    try { return json({ ok: true, ...(await runSchedule(new Date())) }); }
    catch (ex) { return json({ error: String(ex.message || ex).slice(0, 300) }, 500); }
  }

  // a member asking for a test email to themselves
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!bearer) return json({ error: "Log in first." }, 401);
  try {
    const who = await fetch(SB + "/auth/v1/user", { headers: { apikey: KEY, Authorization: "Bearer " + bearer } });
    if (!who.ok) return json({ error: "Your login timed out. Log in again." }, 401);
    const user = await who.json();
    if (!user.id || !user.email) return json({ error: "Log in first." }, 401);
    const now = new Date();
    if (now.getTime() - (lastTest.get(user.id) || 0) < 30000) return json({ error: "One at a time. Try again in a moment." }, 429);
    lastTest.set(user.id, now.getTime());
    const prefs = await rest("/reminder_prefs?select=*&user_id=eq." + user.id);
    const ctx = await loadContext(now);
    if (!ctx.profiles[user.id] || ctx.profiles[user.id].blocked) return json({ error: "Not a member." }, 403);
    const pref = prefs[0] || { pref: "daily", hour: 8, tz: FALLBACK_TZ, unsub_token: "00000000-0000-0000-0000-000000000000", last_sent_at: null };
    const mail = buildEmail(user.id, ctx, pref, { force: true });
    await sendMail(user.email, mail);
    return json({ ok: true });
  } catch (ex) { return json({ error: String(ex.message || ex).slice(0, 300) }, 500); }
}

if (typeof Deno !== "undefined" && Deno.serve) Deno.serve(handler);
// (exposed so the checks that ship with the site can run the same code)
globalThis.__reminders = { due, localParts, contentFor, buildEmail, render, handler, runSchedule, loadContext, dayKeyOf, addDays };
