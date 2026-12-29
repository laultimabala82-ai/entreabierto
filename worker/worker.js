// API de Entreabierto. Lo cerrado (imagen, carta, enlace) nunca sale de aquí hasta que toca.
const HOUR = 3600e3, DAY = 24 * HOUR;
const PHOTOS = 20;
const WAITS = [60e3, HOUR, DAY, 2 * DAY, 7 * DAY];
const STICKERS = ['corazón', 'estrella', 'gato', 'flor', 'fantasma', 'corona'];
const IMG = /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+=*$/;

class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (ok, msg, status = 400) => { if (!ok) throw new Fail(status, msg); };
const str = (v, max, min = 0) => { need(typeof v === 'string', 'Datos no válidos.'); const s = v.trim(); need(s.length >= min && s.length <= max, 'Texto vacío o demasiado largo.'); return s; };
const img = (v, max = 250000) => { need(typeof v === 'string' && v.length <= max && IMG.test(v), 'Imagen no válida o demasiado grande.'); return v; };
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const uid = () => crypto.randomUUID();

async function limit(db, k, max, span) {
  const now = Date.now();
  const { n } = await db.prepare('SELECT count(*) n FROM hits WHERE k=? AND at>?').bind(k, now - span).first();
  need(n < max, 'Demasiados intentos. Prueba más tarde.', 429);
  await db.prepare('INSERT INTO hits(k,at) VALUES(?,?)').bind(k, now).run();
}

// Publicaciones tal como las puede ver `me`: la imagen depende de si está abierta.
async function list(db, me, where, args) {
  const now = Date.now(), my = me?.id ?? '';
  const { results } = await db.prepare(`SELECT p.*, u.name u,
      (SELECT count(*) FROM likes l WHERE l.post_id=p.id) likes,
      EXISTS(SELECT 1 FROM likes l WHERE l.post_id=p.id AND l.user_id=?1) liked,
      (SELECT count(*) FROM notes n WHERE n.post_id=p.id) notes,
      EXISTS(SELECT 1 FROM access a WHERE a.post_id=p.id AND a.user_id=?1) got
    FROM posts p JOIN users u ON u.id=p.user_id ${where} ORDER BY p.created DESC LIMIT 30`).bind(my, ...args).all();
  return Promise.all(results.map(async p => {
    const left = Math.max(0, p.created + p.wait - now);
    const mine = p.user_id === my, open = left === 0 || mine || !!p.got;
    const level = Math.min(7, Math.floor((1 - left / p.wait) * 8));
    const pic = await db.prepare('SELECT data FROM images WHERE post_id=? AND kind=? AND n=?').bind(p.id, open ? 'full' : 'level', open ? 0 : level).first();
    return { id: p.id, u: p.u, h: p.house_id, t: p.title, d: p.hint, wait: p.wait, left, created: p.created, open, mine, hasKey: !!p.key_hash, likes: p.likes, liked: !!p.liked, notes: p.notes, pic: pic?.data };
  }));
}

async function one(db, me, id) {
  const [post] = await list(db, me, 'WHERE p.id=?2', [id]);
  need(post, 'Esa puerta ya no existe.', 404);
  return post;
}

async function route(req, env, path, body, me, ip) {
  const db = env.DB, m = req.method, seg = path.split('/').filter(Boolean);
  const [a, id, b] = seg;
  const user = () => { need(me, 'Primero elige tu nombre.', 401); return me; };

  if (m === 'POST' && a === 'register') {
    const name = str(body.name, 20, 3).toLowerCase();
    need(/^[a-z0-9_.-]+$/.test(name), 'Usa de 3 a 20 letras, números, punto o guion.');
    await limit(db, 'reg:' + ip, 5, HOUR);
    const token = uid() + uid();
    const r = await db.prepare('INSERT OR IGNORE INTO users(id,name,token,created) VALUES(?,?,?,?)').bind(uid(), name, await sha(token), Date.now()).run();
    need(r.meta.changes, 'Ese nombre ya está ocupado.', 409);
    return { token, name };
  }

  if (m === 'GET' && a === 'feed') {
    const house = new URL(req.url).searchParams.get('h');
    const posts = house ? await list(db, me, 'WHERE p.house_id=?2', [house]) : await list(db, me, '', []);
    const ids = [...new Set([...posts.map(p => p.h), house].filter(Boolean))];
    const { results: houses } = await db.prepare(`SELECT h.id, h.name, h.descr, u.name u, h.user_id=?1 mine,
        (SELECT count(*) FROM posts p WHERE p.house_id=h.id) doors,
        (SELECT count(*) FROM posts p WHERE p.house_id=h.id AND p.created+p.wait>?2) locked
      FROM houses h JOIN users u ON u.id=h.user_id WHERE h.user_id=?1 OR h.id IN (SELECT value FROM json_each(?3)) ORDER BY h.created`)
      .bind(me?.id ?? '', Date.now(), JSON.stringify(ids)).all();
    return { me: me?.name ?? null, houses, posts };
  }

  if (m === 'POST' && a === 'houses') {
    const u = user(), name = str(body.name, 40, 1), descr = str(body.desc ?? '', 100);
    const { n } = await db.prepare('SELECT count(*) n FROM houses WHERE user_id=?').bind(u.id).first();
    need(n < 20, 'Máximo 20 casas.');
    const house = uid();
    await db.prepare('INSERT INTO houses(id,user_id,name,descr,created) VALUES(?,?,?,?,?)').bind(house, u.id, name, descr, Date.now()).run();
    return { id: house };
  }

  if (m === 'POST' && a === 'posts' && !id) {
    const u = user();
    const title = str(body.t, 60, 1), hint = str(body.d ?? '', 120), text = str(body.text ?? '', 2000), link = str(body.link ?? '', 500);
    need(!link || (link.startsWith('https://') && URL.canParse(link)), 'El enlace debe empezar por https://');
    need(WAITS.includes(body.wait), 'Espera no válida.');
    need(Array.isArray(body.levels) && body.levels.length === 8, 'Falta la imagen.');
    need(Array.isArray(body.images) && body.images.length <= 4, 'Máximo 4 fotos.');
    const full = img(body.full), levels = body.levels.map(x => img(x, 90000)), images = body.images.map(x => img(x));
    const house = await db.prepare('SELECT id FROM houses WHERE id=? AND user_id=?').bind(String(body.h), u.id).first();
    need(house, 'Elige una de tus casas.');
    await limit(db, 'post:' + u.id, 20, DAY);
    await limit(db, 'post-ip:' + ip, 40, DAY);
    const key = str(body.key ?? '', 40).toLowerCase(), salt = uid(), post = uid();
    const add = db.prepare('INSERT INTO images(post_id,kind,n,data) VALUES(?,?,?,?)');
    await db.batch([
      db.prepare('INSERT INTO posts(id,user_id,house_id,title,hint,wait,created,key_hash,salt,text,link) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .bind(post, u.id, house.id, title, hint, body.wait, Date.now(), key ? await sha(salt + key) : null, salt, text, link),
      add.bind(post, 'full', 0, full), ...levels.map((d, i) => add.bind(post, 'level', i, d)), ...images.map((d, i) => add.bind(post, 'photo', i, d)),
    ]);
    return { id: post };
  }

  if (a === 'posts' && id && !b) {
    if (m === 'DELETE') {
      const r = await db.prepare('DELETE FROM posts WHERE id=? AND user_id=?').bind(id, user().id).run();
      need(r.meta.changes, 'Solo su dueño puede borrarla.', 403);
      return { ok: true };
    }
    const post = await one(db, me, id);
    if (!post.open) return { post };
    const [p, photos, notes, stickers] = await db.batch([
      db.prepare('SELECT text, link FROM posts WHERE id=?').bind(id),
      db.prepare("SELECT n, data FROM images WHERE post_id=? AND kind='photo' ORDER BY n").bind(id),
      db.prepare('SELECT n.id, n.text, u.name u FROM notes n JOIN users u ON u.id=n.user_id WHERE n.post_id=? ORDER BY n.created LIMIT 100').bind(id),
      db.prepare('SELECT id, n, x, y, user_id FROM stickers WHERE post_id=?').bind(id),
    ]);
    return { post, ...p.results[0], images: photos.results.map(r => r.data), nums: photos.results.map(r => r.n), comments: notes.results,
      stickers: stickers.results.map(({ user_id, ...s }) => ({ ...s, mine: post.mine || user_id === me?.id })) };
  }

  // Las fotos de dentro se suben de una en una; solo su dueño las pone o las quita.
  if (a === 'posts' && b === 'photos' && (m === 'POST' || m === 'DELETE')) {
    const u = user();
    need(await db.prepare('SELECT 1 FROM posts WHERE id=? AND user_id=?').bind(id, u.id).first(), 'Solo su dueño puede cambiar las fotos.', 403);
    if (m === 'DELETE') {
      await db.prepare("DELETE FROM images WHERE post_id=? AND kind='photo' AND n=?").bind(id, Number(seg[3])).run();
      return { ok: true };
    }
    const data = img(body.data);
    const { n } = await db.prepare("SELECT count(*) n FROM images WHERE post_id=? AND kind='photo'").bind(id).first();
    need(n < PHOTOS, `Máximo ${PHOTOS} fotos por puerta.`);
    await limit(db, 'photo:' + u.id, 100, DAY);
    await limit(db, 'photo-ip:' + ip, 200, DAY);
    await db.prepare("INSERT INTO images(post_id,kind,n,data) SELECT ?1,'photo',coalesce(max(n),-1)+1,?2 FROM images WHERE post_id=?1 AND kind='photo'").bind(id, data).run();
    return { ok: true };
  }

  if (m === 'POST' && a === 'posts' && b === 'knock') {
    const u = user(), key = str(body.key, 40, 1).toLowerCase();
    const p = await db.prepare('SELECT key_hash, salt FROM posts WHERE id=?').bind(id).first();
    need(p?.key_hash, 'Esta puerta no tiene clave.', 404);
    await limit(db, `key:${id}:${u.id}`, 5, HOUR);
    await limit(db, `key-ip:${id}:${ip}`, 15, HOUR);
    need(await sha(p.salt + key) === p.key_hash, 'Esa no es la clave.', 403);
    await db.prepare('INSERT OR IGNORE INTO access(post_id,user_id) VALUES(?,?)').bind(id, u.id).run();
    return { ok: true };
  }

  if (m === 'POST' && a === 'posts' && b === 'like') {
    const u = user();
    await one(db, u, id);
    const r = await db.prepare('DELETE FROM likes WHERE post_id=? AND user_id=?').bind(id, u.id).run();
    if (!r.meta.changes) await db.prepare('INSERT INTO likes(post_id,user_id) VALUES(?,?)').bind(id, u.id).run();
    return { liked: !r.meta.changes };
  }

  // Notas y pegatinas: solo quien ya puede ver dentro.
  if (m === 'POST' && a === 'posts' && (b === 'notes' || b === 'stickers')) {
    const u = user(), post = await one(db, u, id);
    need(post.open, 'La puerta sigue cerrada.', 403);
    if (b === 'notes') {
      const text = str(body.text, 200, 1);
      await limit(db, 'note:' + u.id, 30, HOUR);
      await db.prepare('INSERT INTO notes(id,post_id,user_id,text,created) VALUES(?,?,?,?,?)').bind(uid(), id, u.id, text, Date.now()).run();
      return { u: u.name, text };
    }
    need(STICKERS.includes(body.n), 'Pegatina no válida.');
    const { n } = await db.prepare('SELECT count(*) n FROM stickers WHERE post_id=?').bind(id).first();
    need(n < 30, 'No caben más pegatinas.');
    await limit(db, 'stk:' + u.id, 60, HOUR);
    const sticker = { id: uid(), n: body.n, x: pos(body.x), y: pos(body.y), mine: true };
    await db.prepare('INSERT INTO stickers(id,post_id,user_id,n,x,y) VALUES(?,?,?,?,?,?)').bind(sticker.id, id, u.id, sticker.n, sticker.x, sticker.y).run();
    return sticker;
  }

  // Mover o quitar: quien la pegó o el dueño de la puerta.
  if (a === 'stickers' && id && (m === 'PATCH' || m === 'DELETE')) {
    const u = user(), own = 'id=?1 AND (user_id=?2 OR post_id IN (SELECT id FROM posts WHERE user_id=?2))';
    const r = m === 'DELETE' ? await db.prepare(`DELETE FROM stickers WHERE ${own}`).bind(id, u.id).run()
      : await db.prepare(`UPDATE stickers SET x=?3, y=?4 WHERE ${own}`).bind(id, u.id, pos(body.x), pos(body.y)).run();
    need(r.meta.changes, 'No es tu pegatina.', 403);
    return { ok: true };
  }
  throw new Fail(404, 'No existe.');
}
const pos = v => { need(Number.isFinite(v), 'Posición no válida.'); return Math.min(95, Math.max(5, v)); };

export default {
  async fetch(req, env) {
    const cors = { 'access-control-allow-origin': env.ORIGIN, 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'origin' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    try {
      const raw = req.method === 'GET' ? '' : await req.text();
      need(raw.length <= 1.5e6, 'Demasiado grande.', 413);
      let body = {};
      try { if (raw) body = JSON.parse(raw); } catch { throw new Fail(400, 'Datos no válidos.'); }
      const token = req.headers.get('authorization')?.replace('Bearer ', '');
      const me = token ? await env.DB.prepare('SELECT id, name FROM users WHERE token=?').bind(await sha(token)).first() : null;
      const ip = (await sha(req.headers.get('cf-connecting-ip') ?? 'local')).slice(0, 16);
      return Response.json(await route(req, env, new URL(req.url).pathname, body ?? {}, me, ip), { headers: cors });
    } catch (e) {
      if (!e.status) console.error(e.stack);
      return Response.json({ error: e.status ? e.message : 'Algo falló. Prueba otra vez.' }, { status: e.status ?? 500, headers: cors });
    }
  },
};
