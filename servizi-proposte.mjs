// ============================================================
// servizi-proposte.mjs: candidati per le schede dei servizi TuttoItalia
// ============================================================
// La ricerca la fa un'attivita' programmata di Claude Code (abbonamento, niente
// crediti API). Questo script le da' gli attrezzi e scrive i risultati:
//
//   node servizi-proposte.mjs istruzioni      regole di ricerca e formato del file
//   node servizi-proposte.mjs elenco          prossime coppie categoria + paese (JSON)
//   node servizi-proposte.mjs importa <file>  mette i candidati in schede_proposte
//
// Le coppie vengono dai servizi "in_preparazione" o "lanciato" e dai paesi
// "in_preparazione" o "attivo", partendo da quelle cercate meno di recente.
// La ricerca propone, una persona verifica e approva dal pannello: da qui
// non si pubblica nulla.
//
// Struttura delle tabelle: supabase/servizi.sql
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (nel cloud: proxy-injected)
// Flag: DRY_RUN=1 -> non scrive; CATEGORIE_PER_GIRO (default 3)
// ============================================================

import fs from 'node:fs';

const SUPA_URL = process.env.SUPABASE_URL;
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DRY_RUN = ['1', 'true'].includes(String(process.env.DRY_RUN));
const PER_GIRO = Math.max(1, Number(process.env.CATEGORIE_PER_GIRO) || 3);
const [cmd, arg] = process.argv.slice(2);

const oggi = new Date().toISOString().slice(0, 10);
// Nelle sessioni cloud la chiave la mette il proxy nell'header apikey: niente Authorization.
const supaHeaders = { apikey: SUPA_KEY, 'Content-Type': 'application/json',
  ...(SUPA_KEY === 'proxy-injected' ? {} : { Authorization: `Bearer ${SUPA_KEY}` }) };
const supa = (path, opts = {}) =>
  fetch(`${SUPA_URL}/rest/v1/${path}`, { ...opts, headers: { ...supaHeaders, ...(opts.headers || {}) } });
const slug = (s) => (s || '').toString().toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const CANTONI_CH = new Set(['AG','AI','AR','BE','BL','BS','FR','GE','GL','GR','JU','LU','NE','NW','OW','SG','SH','SO','SZ','TG','TI','UR','VD','VS','ZG','ZH']);

const ISTRUZIONI = `Cerchi per TuttoItalia (tuttoitalia.ch), il portale degli italiani all'estero, professionisti e attività dove ci si può rivolgere IN ITALIANO. Lavori su ogni coppia categoria + paese che ti dà "elenco".

Per ogni coppia:
- Cerca sul web candidati REALI in quel paese, con priorità alle città indicate (in Svizzera il Ticino solo se il servizio è rivolto anche a chi vive oltralpe). Fai diverse ricerche, anche nella lingua locale con i termini suggeriti, e apri i siti ufficiali per controllare.
- Tieni solo chi mostra una prova che si può parlare italiano: sito in italiano, lingue elencate, nome del titolare con indicazione delle lingue, iscrizione a un elenco italofono. Niente prova = scarta.
- Non riproporre i nomi in "gia_noti".
- Non inventare mai indirizzi, telefoni o email: se non li hai visti in una pagina aperta scrivi null.
- Da 5 a 15 candidati per coppia; zero se non trovi niente di affidabile.

Scrivi un file JSON: un array con un oggetto per OGNI coppia ricevuta (anche quelle senza risultati, così il giro le segna come cercate):
[{"categoria_id": "...", "paese": "CH", "candidati": [
  {"nome": "...", "tipo": "professionista|azienda|negozio|ristorante|ente|associazione", "descrizione": "una frase su cosa offre", "indirizzo": "via e numero o null", "cap": "o null", "citta": "...", "regione": "sigla della suddivisione senza prefisso del paese (cantone in Svizzera: ZH; Land in Germania: BY) o null", "telefono": "o null", "email": "o null", "sito": "url o null", "lingue": ["it","de"], "fonte_url": "pagina realmente aperta (obbligatoria)", "motivo": "la prova che parla italiano"}
]}]
Niente emoji. Mai il trattino lungo (U+2014). Mai una virgola subito prima o subito dopo "e".`;

// Rete di sicurezza sui testi: niente trattino lungo, niente virgola attaccata a "e".
const EM = String.fromCharCode(0x2014);
function pulisci(v) {
  if (v == null) return null;
  const t = String(v).trim().replace(new RegExp(`\\s*${EM}\\s*`, 'g'), ': ')
    .replace(/,(\s+)(e|ed|und|and|et)\b/g, '$1$2').replace(/\b(e|ed|und|and|et),/g, '$1');
  return t || null;
}
const dominio = (u) => {
  try { return new URL(/^https?:/.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, '').toLowerCase(); }
  catch { return null; }
};
// Stessa regola di dedup_key in schede e schede_proposte: dominio del sito se c'e',
// altrimenti nome+cap (o nome+citta').
const chiave = (o) => (o.sito && dominio(o.sito)) || `${slug(o.nome)}-${slug(o.cap || o.citta)}`;
function regione(v, paese) {
  const r = String(v || '').toUpperCase().replace(/^[A-Z]{2}-/, '');
  if (paese === 'CH') return CANTONI_CH.has(r) ? r : null;
  return /^[A-Z0-9]{2,3}$/.test(r) ? r : null;
}

function normalizza(raw, categoria_id, paese) {
  const visti = new Set();
  const out = [];
  for (const o of Array.isArray(raw) ? raw : []) {
    const nome = pulisci(o.nome);
    if (!nome || !/^https?:\/\//.test(o.fonte_url || '')) continue;   // senza nome o fonte non entra
    const riga = {
      categoria_id, paese, nome,
      tipo: pulisci(o.tipo),
      descrizione: pulisci(o.descrizione),
      indirizzo: pulisci(o.indirizzo),
      cap: pulisci(o.cap),
      citta: pulisci(o.citta),
      cantone: regione(o.regione ?? o.cantone, paese),
      telefono: pulisci(o.telefono),
      email: pulisci(o.email),
      sito: pulisci(o.sito),
      lingue: Array.isArray(o.lingue) ? o.lingue.map((l) => String(l).toLowerCase().slice(0, 2)) : null,
      fonte_url: o.fonte_url,
      motivo: pulisci(o.motivo),
      trovata_il: oggi,
    };
    riga.dedup_key = chiave(riga);
    if (visti.has(riga.dedup_key)) continue;
    visti.add(riga.dedup_key);
    out.push(riga);
  }
  return out;
}

async function leggi(path, cosa) {
  const r = await supa(path);
  if (r.status === 404) throw new Error(`tabella mancante (${cosa}): esegui supabase/servizi.sql`);
  if (!r.ok) throw new Error(`lettura ${cosa} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function noti() {
  const [s, p] = await Promise.all([
    leggi('schede?select=dedup_key,nome,paese', 'schede'),
    leggi('schede_proposte?select=dedup_key,nome,paese', 'schede_proposte'),
  ]);
  return [...s, ...p];
}

async function elenco() {
  const paesi = await leggi('paesi?select=codice,nome,citta,termini_ricerca&stato=in.(in_preparazione,attivo)&order=ordine', 'paesi');
  const categorie = await leggi('categorie?select=id,nome,ricerca_hint,paesi,servizi!inner(nome,stato)'
    + '&servizi.stato=in.(in_preparazione,lanciato)', 'categorie');
  const ricerche = await leggi('ricerche?select=categoria_id,paese,ultima_ricerca', 'ricerche');
  const ultima = new Map(ricerche.map((x) => [`${x.categoria_id}|${x.paese}`, x.ultima_ricerca]));
  const coppie = [];
  for (const cat of categorie) {
    for (const p of paesi) {
      if (cat.paesi && !cat.paesi.includes(p.codice)) continue;
      coppie.push({ cat, p, quando: ultima.get(`${cat.id}|${p.codice}`) || '' });
    }
  }
  coppie.sort((a, b) => a.quando.localeCompare(b.quando));   // mai cercate per prime
  const tutti = await noti();
  return coppie.slice(0, PER_GIRO).map(({ cat, p, quando }) => ({
    categoria_id: cat.id,
    paese: p.codice,
    nome_paese: p.nome,
    servizio: cat.servizi.nome,
    categoria: cat.nome,
    chi_cercare: cat.ricerca_hint || cat.nome,
    citta: p.citta || [],
    termini_lingua_locale: p.termini_ricerca || null,
    ultima_ricerca: quando || null,
    gia_noti: tutti.filter((x) => x.paese === p.codice).map((x) => x.nome).slice(0, 150),
  }));
}

async function importa(file) {
  const testo = fs.readFileSync(file, 'utf8');
  const dati = JSON.parse(testo.match(/\[[\s\S]*\]/)[0]);
  const chiaviNote = new Set((await noti()).map((x) => x.dedup_key));
  let totale = 0;
  for (const gruppo of dati) {
    const { categoria_id, paese } = gruppo;
    if (!categoria_id || !/^[A-Z]{2}$/.test(paese || '')) { console.warn('  ? gruppo senza categoria_id o paese, saltato'); continue; }
    const righe = normalizza(gruppo.candidati, categoria_id, paese);
    const nuove = righe.filter((o) => !chiaviNote.has(o.dedup_key));
    nuove.forEach((o) => chiaviNote.add(o.dedup_key));
    const scartati = (Array.isArray(gruppo.candidati) ? gruppo.candidati.length : 0) - righe.length;
    console.log(`  · ${paese} / ${categoria_id}: ${righe.length} validi, ${scartati} senza nome o fonte, ${righe.length - nuove.length} gia' noti: ${nuove.length} nuovi`);
    for (const o of nuove) console.log(`     - ${o.nome} (${o.citta || '?'} ${o.cantone || ''}) ${o.sito || ''}`);
    if (DRY_RUN) continue;
    if (nuove.length) {
      const ins = await supa('schede_proposte?on_conflict=dedup_key', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
        body: JSON.stringify(nuove),
      });
      if (!ins.ok) throw new Error(`inserimento proposte ${ins.status}: ${(await ins.text()).slice(0, 300)}`);
      totale += (await ins.json()).length;
    }
    // La coppia conta come cercata anche se non ha dato risultati.
    const upd = await supa('ricerche?on_conflict=categoria_id,paese', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ categoria_id, paese, ultima_ricerca: new Date().toISOString() }),
    });
    if (!upd.ok) console.error(`    ✗ aggiornamento ricerche ${upd.status}: ${(await upd.text()).slice(0, 200)}`);
  }
  console.log(DRY_RUN ? '  DRY_RUN: niente scritto.' : `✓ Fatto: proposte inserite: ${totale}`);
}

(async () => {
  if (cmd === 'istruzioni') return console.log(ISTRUZIONI);
  if (!SUPA_URL || !SUPA_KEY) {
    console.error('✗ Missing env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY');
    process.exit(1);
  }
  if (cmd === 'elenco') return console.log(JSON.stringify(await elenco(), null, 2));
  if (cmd === 'importa' && arg) return importa(arg);
  console.error('Uso: node servizi-proposte.mjs istruzioni | elenco | importa <file>');
  process.exit(1);
})().catch((e) => { console.error('✗', e.message); process.exit(1); });
