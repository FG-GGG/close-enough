# Close Enough

Multiplayer igra krivotvorenja slika. Ova verzija radi na vlastitom serveru (npr. Render), bez claude.ai.

## Pokretanje lokalno

```
npm install
npm start
```

Otvori http://localhost:3000

## Objava na Renderu

1. Stavi sve datoteke iz ove mape u GitHub repozitorij (bez `node_modules` i `data`).
2. Na render.com: **New + → Web Service** → odaberi repozitorij.
3. Postavke:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
4. Pod **Environment** dodaj (nije obavezno, ali bez toga nema kritičara):
   - `ANTHROPIC_API_KEY` = tvoj ključ s console.anthropic.com
   - `ANTHROPIC_MODEL` = model za kritičara (zadano `claude-sonnet-4-5`)
5. Da se slike iz biblioteke, Dvorana slavnih i ostali podaci ne izgube pri ponovnom pokretanju:
   dodaj **Disk** (npr. mount path `/var/data`, 1 GB) i varijablu `DATA_DIR` = `/var/data`.
   Bez diska Render briše podatke pri svakom ponovnom pokretanju ili novoj verziji.

## Napomene

- Igrači se ne prijavljuju; svaki preglednik dobije nasumični ID.
- Admin (kustos) prijava i dalje je admin / adminpass123 (provjera je u pregledniku, nije prava zaštita).
- Datoteke:
  - `server.js` – server: baza u stvarnom vremenu, sobe uživo, slike, kritičar
  - `public/index.html` – igra
  - `public/claude-shim.js` – adapter koji igri daje isto sučelje kao claude.ai
