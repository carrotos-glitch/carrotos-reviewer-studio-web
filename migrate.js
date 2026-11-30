// One-off copy: DATABASE_URL (source, read only) -> NEW_DATABASE_URL (target).
// Run in the Render Shell:  node migrate.js
// The target work is one transaction: if anything fails, nothing is kept on the target.
const { Pool } = require('pg');

const qi = s => '"' + String(s).replace(/"/g, '""') + '"';

// Describes what is wrong with a connection string WITHOUT ever printing the password.
function problems(v) {
  const out = [];
  if (v !== v.trim() || /\s/.test(v)) out.push('มีช่องว่างหรือขึ้นบรรทัดใหม่ปนอยู่');
  if (/^["']|["']$/.test(v.trim())) out.push('มีเครื่องหมายคำพูดครอบอยู่');
  if (!/^postgres(ql)?:\/\//.test(v.trim())) out.push('ไม่ได้ขึ้นต้นด้วย postgresql://');
  if (v.includes('YOUR-PASSWORD')) out.push('ยังมีคำว่า YOUR-PASSWORD อยู่ (ยังไม่ได้แทนรหัส)');
  const rest = v.trim().replace(/^postgres(ql)?:\/\//, ''), at = rest.lastIndexOf('@');
  if (at < 0) out.push('ไม่มีเครื่องหมาย @ คั่นระหว่างรหัสกับชื่อเครื่อง');
  else {
    const info = rest.slice(0, at), host = rest.slice(at + 1), c = info.indexOf(':'), pw = c < 0 ? '' : info.slice(c + 1);
    if (!pw) out.push('ไม่มีรหัสผ่านหลังเครื่องหมาย :');
    else if (/^\[.*\]$/.test(pw)) out.push('รหัสผ่านยังมีวงเล็บ [ ] ครอบอยู่ ให้ลบวงเล็บออก');
    else if (/[^A-Za-z0-9._~%-]/.test(pw)) out.push('รหัสผ่านมีเครื่องหมายพิเศษ ให้รีเซ็ตเป็นตัวอักษรและตัวเลขเท่านั้น');
    // never echo any part of the value: a mistyped value can hold the password anywhere
    if (!/^[a-z0-9.-]+\.pooler\.supabase\.com:5432\/postgres$/.test(host)) out.push('ส่วนหลัง @ ไม่ตรงกับ Session pooler (ต้องลงท้ายด้วย .pooler.supabase.com:5432/postgres)');
  }
  return out;
}

// Easiest setup: put only the database password in NEW_DB_PASSWORD; the rest is fixed.
function fromPassword(pw) {
  if (pw !== pw.trim() || /\s/.test(pw)) throw new Error('NEW_DB_PASSWORD มีช่องว่างหรือขึ้นบรรทัดใหม่ปนอยู่');
  if (pw.startsWith('postgres')) throw new Error('NEW_DB_PASSWORD ให้ใส่เฉพาะรหัสผ่าน ไม่ใช่ลิงก์');
  return 'postgresql://postgres.yqnoobsbdbizwpnfqsgl:' + encodeURIComponent(pw) + '@aws-0-us-west-2.pooler.supabase.com:5432/postgres';
}

async function main() {
  const from = process.env.DATABASE_URL, to = process.env.NEW_DB_PASSWORD ? fromPassword(process.env.NEW_DB_PASSWORD) : process.env.NEW_DATABASE_URL;
  if (!from || !to) throw new Error('ยังไม่ได้ตั้ง NEW_DB_PASSWORD');
  const bad = problems(to);
  if (bad.length) throw new Error('NEW_DATABASE_URL ยังไม่ถูกต้อง:\n- ' + bad.join('\n- '));
  if (from === to) throw new Error('Source and target are the same database');
  const local = u => /@dpg-[a-z0-9-]+(:\d+)?\//i.test(u);
  const clean = u => u.replace(/([?&])sslmode=[^&]*&?/i, '$1').replace(/[?&]$/, '');
  const src = new Pool({ connectionString: clean(from), ssl: local(from) ? false : { rejectUnauthorized: false }, max: 1 });
  const dst = new Pool({ connectionString: clean(to), ssl: { rejectUnauthorized: false }, max: 1 });
  const s = await src.connect(), d = await dst.connect();
  try {
    await s.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await d.query('BEGIN');

    const tables = (await s.query(`SELECT c.oid, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY c.relname`)).rows;
    if (!tables.length) throw new Error('No tables found in the source');

    for (const t of tables) {
      const exists = (await d.query('SELECT to_regclass($1) AS r', ['public.' + qi(t.name)])).rows[0].r;
      if (exists) throw new Error('Target already has table ' + t.name + ' - stopped so nothing is overwritten');
    }

    const seqs = (await s.query(`SELECT c.relname AS name, format_type(q.seqtypid, NULL) AS type, q.seqincrement AS inc,
        EXISTS(SELECT 1 FROM pg_depend p WHERE p.objid=c.oid AND p.deptype='i') AS is_identity
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_sequence q ON q.seqrelid=c.oid
      WHERE n.nspname='public' AND c.relkind='S'`)).rows;
    for (const q of seqs) if (!q.is_identity) await d.query(`CREATE SEQUENCE public.${qi(q.name)} AS ${q.type} INCREMENT BY ${Number(q.inc)}`);

    for (const t of tables) {
      t.cols = (await s.query(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull,
          a.attidentity AS ident, a.attgenerated AS gen, pg_get_expr(ad.adbin, ad.adrelid) AS def
        FROM pg_attribute a LEFT JOIN pg_attrdef ad ON ad.adrelid=a.attrelid AND ad.adnum=a.attnum
        WHERE a.attrelid=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [t.oid])).rows;
      const defs = t.cols.map(c => {
        let x = qi(c.name) + ' ' + c.type;
        if (c.gen === 's') x += ` GENERATED ALWAYS AS (${c.def}) STORED`;
        else if (c.ident) x += ` GENERATED ${c.ident === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`;
        else if (c.def !== null) x += ' DEFAULT ' + c.def;
        if (c.notnull) x += ' NOT NULL';
        return x;
      });
      await d.query(`CREATE TABLE public.${qi(t.name)} (${defs.join(', ')})`);
      // Supabase exposes the public schema through its Data API: RLS with no policy blocks that,
      // while the database owner used by the app is not affected.
      await d.query(`ALTER TABLE public.${qi(t.name)} ENABLE ROW LEVEL SECURITY`);
    }

    for (const t of tables) {
      const list = t.cols.filter(c => c.gen !== 's').map(c => qi(c.name)).join(', ');
      const over = t.cols.some(c => c.ident === 'a') ? 'OVERRIDING SYSTEM VALUE ' : '';
      for (let off = 0; ; off += 200) {
        const r = (await s.query(`SELECT COALESCE(json_agg(x), '[]')::text AS j, COUNT(*)::int AS n FROM (SELECT * FROM public.${qi(t.name)} ORDER BY ctid LIMIT 200 OFFSET ${off}) x`)).rows[0];
        if (r.n) await d.query(`INSERT INTO public.${qi(t.name)} (${list}) ${over}SELECT ${list} FROM json_populate_recordset(NULL::public.${qi(t.name)}, $1::json)`, [r.j]);
        if (r.n < 200) break;
      }
    }

    const cons = (await s.query(`SELECT c.relname AS tbl, k.conname AS name, k.contype AS type, pg_get_constraintdef(k.oid) AS def
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND k.contype IN ('p','u','c','f','x')`)).rows;
    const order = { p: 0, u: 1, x: 2, c: 3, f: 4 };
    cons.sort((a, b) => order[a.type] - order[b.type]);
    for (const k of cons) await d.query(`ALTER TABLE public.${qi(k.tbl)} ADD CONSTRAINT ${qi(k.name)} ${k.def}`);

    const idx = (await s.query(`SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid=i.indexrelid)`)).rows;
    for (const x of idx) await d.query(x.def);

    for (const q of seqs) {
      const v = (await s.query(`SELECT last_value, is_called FROM public.${qi(q.name)}`)).rows[0];
      await d.query('SELECT setval($1::regclass, $2, $3)', ['public.' + qi(q.name), v.last_value, v.is_called]);
    }

    let ok = true;
    for (const t of tables) {
      const a = (await s.query(`SELECT COUNT(*)::int AS n FROM public.${qi(t.name)}`)).rows[0].n;
      const b = (await d.query(`SELECT COUNT(*)::int AS n FROM public.${qi(t.name)}`)).rows[0].n;
      console.log(`${a === b ? 'OK  ' : 'DIFF'} ${t.name}: old=${a} new=${b}`);
      if (a !== b) ok = false;
    }
    if (!ok) throw new Error('Row counts differ');
    await d.query('COMMIT');
    await s.query('COMMIT');
    console.log(`DONE: copied ${tables.length} tables`);
  } catch (e) {
    await d.query('ROLLBACK').catch(() => {});
    await s.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    s.release(); d.release();
    await src.end(); await dst.end();
  }
}

main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
