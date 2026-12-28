# Entreabierto

Red social en pixel art: cada quien tiene casas (espacios con nombre) y dentro cuelga puertas que llegan pixeladas y se abren con el tiempo o con una clave.

- Página: GitHub Pages (`index.html`).
- Servidor: Cloudflare Worker + D1 (`worker/`). Publicar: `cd worker && npx wrangler deploy`.
- La cuenta de cada persona es una llave guardada en su navegador: si la borra, la pierde.

## Moderar

En el panel de Cloudflare: D1 → `entreabierto` → Console.

```sql
SELECT p.id, u.name, p.title FROM posts p JOIN users u ON u.id=p.user_id ORDER BY p.created DESC;
DELETE FROM posts WHERE id='...';      -- borrar una puerta
DELETE FROM users WHERE name='...';    -- borrar a alguien y todo lo suyo
```

Letra: Pixelify Sans (ver FONT-LICENSE.txt).
