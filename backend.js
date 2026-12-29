/* الربط مع Supabase: الدخول والسجلات والملفات. الصلاحيات نفسها مطبقة في قاعدة البيانات (setup.sql). */
window.BE = (() => {
  const cfg = window.CONTROL_CONFIG || {}, DOMAIN = '@mishkat.local';
  const url = (cfg.url || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, ''), key = (cfg.key || '').trim();
  const configured = /^https?:\/\//.test(url) && key.length > 20 && !key.startsWith('sb_secret_');
  const sb = configured ? supabase.createClient(url, key, { auth: { storageKey: 'mishkat-control', detectSessionInUrl: false } }) : null;
  const COL = ['exams', 'committees', 'handins', 'submits', 'files', 'events'];
  let role = null, guest = false, rows = {}, last = '', subs = {}, fails = null, timer = null, busy = null, session = 0;
  const reset = () => { rows = Object.fromEntries([...COL, 'students'].map(c => [c, {}])); last = ''; };
  const fail = (code, e) => Object.assign(new Error(e?.message || code), { code });
  const codeOf = e => /conflict/.test(e.message) ? 'conflict' : e.code === '42501' || /denied|row-level/.test(e.message) ? 'denied' : 'network';

  function snapshot(c) {
    const docs = Object.entries(rows[c]).filter(([, r]) => !r.deleted).map(([id, r]) => {
      let d = r.data;
      if (c === 'committees') { const s = rows.students[id]; d = { ...d, students: s && !s.deleted ? s.data.students || [] : [] }; }
      return { id, data: () => d };
    });
    subs[c]?.({ docs, metadata: { fromCache: false } });
  }
  function take(list) {
    const touched = new Set();
    for (const r of list) {
      const old = rows[r.col]?.[r.id];
      if (r.updated_at > last) last = r.updated_at;
      if (old && old.v >= r.v) continue;
      rows[r.col][r.id] = r; touched.add(r.col === 'students' ? 'committees' : r.col);
    }
    return touched;
  }
  /* يقرأ ما تغيّر فقط منذ آخر قراءة، مع تداخل 10 ثوانٍ حتى لا يفوته حفظ متزامن */
  async function pull() {
    const me = session, since = last ? new Date(Date.parse(last) - 10000).toISOString() : '', got = [];
    for (let from = 0; ; from += 1000) {
      let q = sb.from('docs').select('col,id,stage,data,deleted,v,updated_at').order('col').order('id').range(from, from + 999);
      if (since) q = q.gt('updated_at', since);
      const { data, error } = await q;
      if (error) throw fail(codeOf(error), error);
      got.push(...data);
      if (data.length < 1000) break;
    }
    if (me === session) return take(got);
    return new Set();
  }
  const sync = () => busy ||= pull().then(t => { fails?.(false); t.forEach(snapshot); }, () => fails?.(true)).finally(() => { busy = null; });
  function loop() { clearInterval(timer); timer = setInterval(() => { if (role && !document.hidden) sync(); }, role === 'view' ? 25000 : 10000); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && role) sync(); });
  addEventListener('online', () => role && sync());

  async function save(col, id, data) {
    const { data: r, error } = await sb.rpc('save_doc', { p_col: col, p_id: id, p_data: data, p_v: rows[col][id]?.v ?? null });
    if (error) { const c = codeOf(error); await busy; await sync(); COL.forEach(snapshot); throw fail(c, error); }
    if (r?.id) { rows[col][id] = r; }
  }
  async function set(col, id, v) {
    if (col !== 'committees') return save(col, id, v);
    const { students = [], ...c } = v || {};
    await save(col, id, v ? c : null);
    const old = rows.students[id], had = old && !old.deleted ? JSON.stringify(old.data.students) : '[]';
    if (!v) { if (old && !old.deleted) await save('students', id, null); }
    else if (JSON.stringify(students) !== had) await save('students', id, { stage: c.stage, students });
  }

  const sess = async () => (await sb.auth.getSession()).data.session;
  /* بلا جلسة دخول يعمل الزائر بصلاحية العرض فقط، وقاعدة البيانات هي التي تحدد ما يراه */
  async function enter() {
    const g = !await sess(), { data, error } = await sb.rpc('my_role');
    if (error) throw fail(/JWT|401/.test(error.message + error.code) ? 'expired' : 'network', error);
    if (!data && g) return null;
    if (!data) { await sb.auth.signOut({ scope: 'local' }); throw fail('norole'); }
    role = data; guest = g; session++; reset(); loop(); return role;
  }

  /* انتهت جلسة محرر ولم تتجدد: يعود لشاشة الدخول ولا يبقى بصلاحية الزائر دون أن يعلم */
  let dropped = null;
  sb?.auth.onAuthStateChange(e => { if (e === 'SIGNED_OUT' && role && !guest) { role = null; session++; clearInterval(timer); dropped?.(); } });

  return {
    configured, get role() { return role; }, get guest() { return guest; },
    resume: async () => configured ? enter() : null,
    async signIn(user, pass) {
      const email = user.includes('@') ? user : user.toLowerCase() + DOMAIN;
      const { error } = await sb.auth.signInWithPassword({ email, password: pass });
      if (error) throw fail(error.status === 400 ? 'wrong' : error.status === 429 ? 'many' : 'network', error);
      return enter();
    },
    async signOut() { role = null; session++; clearInterval(timer); subs = {}; reset(); await sb?.auth.signOut({ scope: 'local' }); },
    async password(p) { const { error } = await sb.auth.updateUser({ password: p }); if (error) throw fail(error.code || 'network', error); },
    onTrouble: f => { fails = f; },
    onDrop: f => { dropped = f; },
    async load() { const t = await pull(); return t; },
    db: {
      collection: c => ({ onSnapshot(ok) { subs[c] = ok; snapshot(c); } }),
      doc(k) { const i = k.indexOf('/'), c = k.slice(0, i), id = k.slice(i + 1); return { set: v => set(c, id, v), delete: () => set(c, id, null) }; }
    },
    assets: {
      async upload(f, { type, stage }) {
        if (!['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(type)) throw fail('unsupported_type');
        if (f.size > 50 * 1048576) throw fail('too_large');
        const id = `${stage}/${crypto.randomUUID()}.${type === 'application/pdf' ? 'pdf' : type.split('/')[1]}`;
        const { error } = await sb.storage.from('files').upload(id, f, { contentType: type });
        if (error) throw fail('network', error);
        return { id };
      }
    },
    async file(asset) { const { data, error } = await sb.storage.from('files').download(asset); if (error) throw fail('network', error); return data; },

    /* النسخة الاحتياطية: كل السجلات والملفات في ملف واحد */
    async backup(step) {
      await sync();
      const docs = [], files = {}, F = Object.entries(rows.files).filter(([, r]) => !r.deleted && r.data.asset);
      for (const c of [...COL, 'students']) for (const [id, r] of Object.entries(rows[c])) if (!r.deleted) docs.push({ col: c, id, data: r.data });
      for (const [i, [, r]] of F.entries()) {
        step(i + 1, F.length); const b = await this.file(r.data.asset);
        files[r.data.asset] = await new Promise((ok, no) => { const x = new FileReader(); x.onload = () => ok(x.result); x.onerror = no; x.readAsDataURL(b); });
      }
      return new Blob([JSON.stringify({ kind: 'mishkat-control', v: 1, at: new Date().toISOString(), docs, files })], { type: 'application/json' });
    },
    async restore(blob, replace, step) {
      let p; try { p = JSON.parse(await blob.text()); } catch { throw fail('badfile'); }
      if (p.kind !== 'mishkat-control' || !Array.isArray(p.docs)) throw fail('badfile');
      await sync();
      const list = p.docs.filter(d => rows[d.col] && (replace || !rows[d.col][d.id] || rows[d.col][d.id].deleted)); let n = 0;
      const one = async d => {
        const a = d.col === 'files' && d.data.asset;
        if (a && p.files[a]) {
          const b = await (async u => { const [m, t] = u.split(','), s = atob(t), y = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) y[i] = s.charCodeAt(i); return new Blob([y], { type: m.slice(5).split(';')[0] }); })(p.files[a]);
          const { error } = await sb.storage.from('files').upload(a, b, { contentType: b.type, upsert: true });
          if (error) throw fail('network', error);
        }
        const { data: r, error } = await sb.rpc('save_doc', { p_col: d.col, p_id: d.id, p_data: d.data, p_v: null });
        if (error) throw fail(codeOf(error), error);
        rows[d.col][d.id] = r; step(++n, list.length);
      };
      const q = [...list]; await Promise.all([1, 2, 3, 4].map(async () => { for (let d; (d = q.shift());) await one(d); }));
      COL.forEach(snapshot); return { added: list.length, kept: p.docs.length - list.length };
    }
  };
})();
