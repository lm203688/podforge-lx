/* PodForge business module: local-first podcast script drafting + BYOK AI beat sheet.
   Flow: create one show (name, topic, target minutes) -> add segments with titles, minutes
   and talking points -> watch running time against the target -> BYOK AI drafts a beat sheet
   and a draft line per segment -> export as plain text or Markdown.
   Free: one show by hand, up to ~20 AI generations per month (soft limit). Pro: unlimited.
   PodForge is a script drafting tool; it does not record, host, distribute, or monetize audio.
   v1 excludes multiple shows, audio recording/editing, publishing, monetization, guest scheduling.
   Factory module contract: MODULE = { id, title, order, init(ctx), render(el) }. */
import { makeLimit } from './limit.js';

export const MODULE = {
  id: 'podforge',
  title: 'Show',
  order: 70,
  async init(ctx) {
    const api = makePodforge(ctx.config, ctx);
    ctx.podforge = api;
    return api;
  },
  render(el) { el.__api.render(el); }
};

export function makePodforge(config, ctx) {
  const cfg = config || {};
  const aiLimit = (ctx && ctx.limit) || makeLimit({ prefix: 'podforge_ai_', max: 20 });
  const isPro = () => Boolean(ctx && ctx.pro && ctx.pro.isPro && ctx.pro.isPro());

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtMin(m) { return m + ' min'; }

  /* ---------- shows ---------- */

  async function listShows() {
    return (await ctx.db.getAll('shows')).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  }

  async function currentShow() {
    const s = await listShows();
    return s[0] || null;
  }

  async function createShow(rec) {
    const name = String(rec.name || '').trim();
    if (!name) return { ok: false, error: 'Enter a show name.' };
    const existing = await listShows();
    if (existing.length >= (cfg.maxShows || 1)) {
      return { ok: false, error: 'PodForge drafts one show at a time in Free. Delete the current show to start another.' };
    }
    const id = await ctx.db.add('shows', {
      name,
      topic: String(rec.topic || '').trim(),
      targetMinutes: Math.max(1, parseInt(rec.targetMinutes, 10) || 30),
      createdAt: new Date().toISOString()
    });
    return { ok: true, id };
  }

  async function updateShow(id, rec) {
    const s = (await listShows()).find((x) => String(x.id) === String(id));
    if (!s) return { ok: false, error: 'Show not found.' };
    await ctx.db.put('shows', Object.assign({}, s, rec));
    return { ok: true };
  }

  async function removeShow(id) {
    await ctx.db.del('shows', id);
    const segs = (await ctx.db.getAll('segments')).filter((s) => String(s.showId) === String(id));
    await Promise.all(segs.map((s) => ctx.db.del('segments', s.id)));
    return { ok: true };
  }

  /* ---------- segments ---------- */

  async function listSegments(showId) {
    return (await ctx.db.getAll('segments'))
      .filter((s) => String(s.showId) === String(showId))
      .sort((a, b) => Number(a.order || 0) - Number(b.order || 0));
  }

  async function addSegment(rec) {
    const title = String(rec.title || '').trim();
    if (!title) return { ok: false, error: 'Enter a segment title.' };
    const segs = await listSegments(rec.showId);
    const id = await ctx.db.add('segments', {
      showId: String(rec.showId),
      order: segs.length ? Math.max.apply(null, segs.map((s) => Number(s.order || 0))) + 1 : 1,
      title,
      minutes: Math.max(0, parseInt(rec.minutes, 10) || 0),
      bullets: Array.isArray(rec.bullets) ? rec.bullets : [],
      draft: String(rec.draft || '').trim(),
      source: rec.source === 'ai' ? 'ai' : 'manual'
    });
    return { ok: true, id };
  }

  async function updateSegment(id, rec) {
    const all = await ctx.db.getAll('segments');
    const s = all.find((x) => String(x.id) === String(id));
    if (!s) return { ok: false, error: 'Segment not found.' };
    await ctx.db.put('segments', Object.assign({}, s, rec));
    return { ok: true };
  }

  async function removeSegment(id) { await ctx.db.del('segments', id); return { ok: true }; }

  async function moveSegment(id, dir) {
    const all = (await ctx.db.getAll('segments')).sort((a, b) => Number(a.order || 0) - Number(b.order || 0));
    const i = all.findIndex((x) => String(x.id) === String(id));
    if (i < 0) return { ok: false };
    const j = i + dir;
    if (j < 0 || j >= all.length) return { ok: false };
    const a = all[i], b = all[j];
    await ctx.db.put('segments', Object.assign({}, a, { order: Number(b.order || 0) }));
    await ctx.db.put('segments', Object.assign({}, b, { order: Number(a.order || 0) }));
    return { ok: true };
  }

  /* ---------- running time ---------- */

  async function running(showId) {
    const segs = await listSegments(showId);
    const total = segs.reduce((a, b) => a + Number(b.minutes || 0), 0);
    return { total, count: segs.length };
  }

  /* ---------- AI beat sheet (BYOK, no proxy) ---------- */

  function showText(show) {
    const segs = [];
    return 'Show: ' + show.name + (show.topic ? ' | topic: ' + show.topic : '') + ' | target length: ' + (show.targetMinutes || 30) + ' minutes.' +
      (segs.length ? '\nExisting segments: ' + segs.join(', ') : '');
  }

  async function generateBeatSheet(opts) {
    opts = opts || {};
    if (!isPro() && aiLimit.remaining() === 0) {
      return { ok: false, error: 'Free plan AI generations are used up this month (up to ~' + aiLimit.max + '). Pro removes the limit.' };
    }
    const show = await currentShow();
    if (!show) return { ok: false, error: 'Create a show first.' };
    const input = showText(show);
    const apiKey = (ctx.settings && ctx.settings.getKey()) || '';
    const r = await ctx.gemini.extract(input, { mock: !!opts.mock, apiKey, provider: 'gemini' });
    if (!r.ok) return { ok: false, error: r.error || 'AI request failed.' };
    const segs = (r.data && r.data.segments) || [];
    for (const s of segs.slice(0, 40)) {
      if (!s || !s.title) continue;
      await ctx.db.add('segments', {
        showId: String(show.id),
        order: (await listSegments(show.id)).length + 1,
        title: String(s.title),
        minutes: Math.max(0, parseInt(s.minutes, 10) || 0),
        bullets: Array.isArray(s.bullets) ? s.bullets.slice(0, 10).map(String) : [],
        draft: String(s.draft || ''),
        source: 'ai'
      });
    }
    if (!isPro()) aiLimit.recordUsage();
    return { ok: true, count: segs.length };
  }

  /* ---------- export ---------- */

  async function exportText(show, segs, kind) {
    const lines = [];
    if (kind === 'md') lines.push('# ' + show.name + (show.topic ? ' - ' + show.topic : ''));
    else lines.push(show.name + (show.topic ? ' - ' + show.topic : ''));
    lines.push('');
    let n = 1;
    for (const s of segs) {
      if (kind === 'md') {
        lines.push('## ' + n + '. ' + s.title + ' (' + fmtMin(s.minutes) + ')');
        lines.push('');
        if (s.bullets && s.bullets.length) { lines.push('- ' + s.bullets.join('\n- ')); lines.push(''); }
        if (s.draft) { lines.push('> ' + s.draft); lines.push(''); }
      } else {
        lines.push(n + '. ' + s.title + ' (' + fmtMin(s.minutes) + ')');
        if (s.bullets && s.bullets.length) lines.push('   - ' + s.bullets.join('\n   - '));
        if (s.draft) lines.push('   ' + s.draft);
        lines.push('');
      }
      n++;
    }
    return lines.join('\n');
  }

  async function download(name, content, ext) {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name + ext;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return { ok: true, file: name + ext };
  }

  /* ---------- UI ---------- */

  async function render(el) {
    const show = await currentShow();
    if (!show) { await renderNew(el); return; }
    const segs = await listSegments(show.id);
    const run = await running(show.id);
    const remaining = aiLimit.remaining();
    const diff = show.targetMinutes - run.total;

    el.innerHTML =
      '<div class="panel">' +
        '<div class="row"><div class="grow"><h2>' + esc(show.name) + '</h2>' +
        '<p class="muted small">' + (show.topic ? esc(show.topic) + ' | ' : '') + 'target ' + fmtMin(show.targetMinutes) + ' | ' +
        '<b>' + fmtMin(run.total) + '</b> planned (' + (diff >= 0 ? diff + ' min left' : (-diff) + ' min over') + ') · ' + run.count + ' segments</p></div>' +
        '<button class="ghost" data-x="delete">Delete show</button></div>' +
        '<div class="row"><button class="ghost" data-x="edit">Edit show</button>' +
        '<button class="ghost" data-x="gen">AI beat sheet</button>' +
        '<button class="ghost" data-x="genmock">Preview (offline demo)</button></div>' +
        '<p class="muted small" data-x="ainote">' + (isPro() ? 'Pro: unlimited AI generation.' : 'Free: up to ~' + aiLimit.max + ' AI generations per month, ' + remaining + ' left.') + '</p>' +
        '<p class="muted small" data-x="notice"></p>' +
      '</div>' +
      '<div class="panel"><h2>Segments</h2><div class="list" data-x="segs"></div></div>' +
      '<div class="panel"><h2>Add a segment</h2>' +
        '<div class="grid">' +
        '<label><span>Title</span><input data-x="title" placeholder="Cold open" /></label>' +
        '<label><span>Minutes</span><input data-x="minutes" type="number" min="0" step="1" placeholder="5" /></label>' +
        '<label><span>Talking points (one per line)</span><textarea data-x="bullets" rows="2" placeholder="hook' + String.fromCharCode(10) + 'what this is about"></textarea></label>' +
        '<label><span>Draft line</span><input data-x="draft" placeholder="Optional" /></label>' +
        '</div>' +
        '<div class="row"><button class="primary" data-x="add">Add segment</button>' +
        '<button class="ghost" data-x="txt">Export text</button>' +
        '<button class="ghost" data-x="md">Export Markdown</button></div>' +
      '</div>';

    function q(s) { return el.querySelector(s); }

    function renderSegs() {
      const box = q('[data-x="segs"]');
      if (!segs.length) { box.innerHTML = '<p class="muted">No segments yet. Add one, or let the AI draft a beat sheet.</p>'; return; }
      box.innerHTML = segs.map((s, i) =>
        '<div class="item"><b>' + (i + 1) + '. ' + esc(s.title) + '</b> <span class="badge">' + fmtMin(s.minutes) + '</span>' +
        (s.source === 'ai' ? ' <span class="muted small">AI</span>' : '') +
        (s.bullets && s.bullets.length ? '<div class="muted small">' + s.bullets.map(esc).join(' · ') + '</div>' : '') +
        (s.draft ? '<div class="muted small">' + esc(s.draft) + '</div>' : '') +
        '<span class="grow"></span>' +
        '<button class="ghost" data-up="' + esc(s.id) + '"' + (i === 0 ? ' disabled' : '') + '>Up</button>' +
        '<button class="ghost" data-down="' + esc(s.id) + '"' + (i === segs.length - 1 ? ' disabled' : '') + '>Down</button>' +
        '<button class="ghost" data-del="' + esc(s.id) + '">Remove</button></div>').join('');
      box.querySelectorAll('[data-up]').forEach((b) => b.addEventListener('click', async () => { await api.moveSegment(b.dataset.up, -1); await render(el); }));
      box.querySelectorAll('[data-down]').forEach((b) => b.addEventListener('click', async () => { await api.moveSegment(b.dataset.down, 1); await render(el); }));
      box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => { await api.removeSegment(b.dataset.del); await render(el); }));
    }

    q('[data-x="add"]').addEventListener('click', async () => {
      const bullets = q('[data-x="bullets"]').value.split('\n').map((s) => s.trim()).filter(Boolean);
      const r = await api.addSegment({ showId: show.id, title: q('[data-x="title"]').value, minutes: q('[data-x="minutes"]').value, bullets, draft: q('[data-x="draft"]').value });
      q('[data-x="notice"]').textContent = r.ok ? 'Segment added.' : r.error;
      if (r.ok) { q('[data-x="title"]').value = ''; q('[data-x="minutes"]').value = ''; q('[data-x="bullets"]').value = ''; q('[data-x="draft"]').value = ''; }
      await render(el);
    });

    q('[data-x="gen"]').addEventListener('click', async () => {
      const r = await api.generateBeatSheet({});
      q('[data-x="notice"]').textContent = r.ok ? 'AI added ' + r.count + ' segments. Review and edit each one.' : (r.error || 'AI request failed.');
      if (r.ok) await render(el);
    });

    q('[data-x="genmock"]').addEventListener('click', async () => {
      const r = await api.generateBeatSheet({ mock: true });
      q('[data-x="notice"]').textContent = r.ok ? 'Offline demo added ' + r.count + ' segments. Review and edit each one.' : (r.error || 'AI request failed.');
      if (r.ok) await render(el);
    });

    q('[data-x="txt"]').addEventListener('click', async () => {
      const segs2 = await listSegments(show.id);
      const content = await api.exportText(show, segs2, 'txt');
      const r = await api.download(show.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), content, '.txt');
      q('[data-x="notice"]').textContent = 'Exported ' + r.file + '.';
    });

    q('[data-x="md"]').addEventListener('click', async () => {
      const segs2 = await listSegments(show.id);
      const content = await api.exportText(show, segs2, 'md');
      const r = await api.download(show.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), content, '.md');
      q('[data-x="notice"]').textContent = 'Exported ' + r.file + '.';
    });

    q('[data-x="delete"]').addEventListener('click', async () => {
      if (window.confirm('Delete this show and all of its segments?')) { await api.removeShow(show.id); await render(el); }
    });

    q('[data-x="edit"]').addEventListener('click', () => renderEdit(el, show));

    renderSegs();
  }

  async function renderNew(el) {
    el.innerHTML =
      '<div class="panel narrow"><h2>Start a show</h2>' +
      '<div class="grid">' +
      '<label><span>Show name</span><input data-x="name" placeholder="The Daily Brief" /></label>' +
      '<label><span>Topic</span><input data-x="topic" placeholder="What this episode is about" /></label>' +
      '<label><span>Target length (minutes)</span><input data-x="target" type="number" min="1" step="1" value="30" /></label>' +
      '</div>' +
      '<div class="row"><button class="primary" data-x="create">Create show</button></div>' +
      '<p class="muted small">Free: one show at a time, drafted by hand, plus up to ~' + aiLimit.max + ' AI generations per month. Pro removes the AI limit.</p>' +
      '<p class="muted small" data-x="notice"></p></div>';
    const q = (s) => el.querySelector(s);
    q('[data-x="create"]').addEventListener('click', async () => {
      const r = await api.createShow({ name: q('[data-x="name"]').value, topic: q('[data-x="topic"]').value, targetMinutes: q('[data-x="target"]').value });
      q('[data-x="notice"]').textContent = r.ok ? 'Show created.' : r.error;
      if (r.ok) await render(el);
    });
  }

  function renderEdit(el, show) {
    el.innerHTML =
      '<div class="panel narrow"><h2>Edit show</h2>' +
      '<div class="grid">' +
      '<label><span>Show name</span><input data-x="name" value="' + esc(show.name) + '" /></label>' +
      '<label><span>Topic</span><input data-x="topic" value="' + esc(show.topic) + '" /></label>' +
      '<label><span>Target length (minutes)</span><input data-x="target" type="number" min="1" step="1" value="' + (show.targetMinutes || 30) + '" /></label>' +
      '</div>' +
      '<div class="row"><button class="primary" data-x="save">Save</button><button class="ghost" data-x="cancel">Cancel</button></div>' +
      '<p class="muted small" data-x="notice"></p></div>';
    const q = (s) => el.querySelector(s);
    q('[data-x="save"]').addEventListener('click', async () => {
      const r = await api.updateShow(show.id, { name: q('[data-x="name"]').value, topic: q('[data-x="topic"]').value, targetMinutes: q('[data-x="target"]').value });
      if (r.ok) await render(el); else q('[data-x="notice"]').textContent = r.error;
    });
    q('[data-x="cancel"]').addEventListener('click', () => render(el));
  }

  return {
    listShows, currentShow, createShow, updateShow, removeShow,
    listSegments, addSegment, updateSegment, removeSegment, moveSegment,
    running, generateBeatSheet, exportText, download, render
  };
}
