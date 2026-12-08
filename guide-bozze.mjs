// ============================================================
// guide-bozze.mjs: bozze delle guide pratiche dei servizi TuttoItalia
// ============================================================
// Le bozze le scrive un'attivita' programmata di Claude Code (abbonamento,
// niente crediti API). Questo script le da' gli attrezzi e salva i testi:
//
//   node guide-bozze.mjs istruzioni      regole di scrittura e formato del file
//   node guide-bozze.mjs elenco          prossime guide della scaletta (JSON)
//   node guide-bozze.mjs importa <file>  salva le bozze e le passa a "in_revisione"
//
// Prende le guide in stato "bozza" ancora senza testo dei servizi
// "in_preparazione" o "lanciato". Scarta le bozze senza fonti o troppo corte.
// Una persona controlla e pubblica dal pannello: da qui non si pubblica nulla.
//
// Struttura delle tabelle: supabase/servizi.sql
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (nel cloud: proxy-injected)
// Flag: DRY_RUN=1 -> non scrive; GUIDE_PER_GIRO (default 2); GUIDA=<slug> per una sola
// ============================================================

import fs from 'node:fs';

const SUPA_URL = process.env.SUPABASE_URL;
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DRY_RUN = ['1', 'true'].includes(String(process.env.DRY_RUN));
const PER_GIRO = Math.max(1, Number(process.env.GUIDE_PER_GIRO) || 2);
const SOLO = (process.env.GUIDA || '').trim();
const [cmd, arg] = process.argv.slice(2);

const traUnAnno = new Date(Date.now() + 365 * 864e5).toISOString().slice(0, 10);
// Nelle sessioni cloud la chiave la mette il proxy nell'header apikey: niente Authorization.
const supaHeaders = { apikey: SUPA_KEY, 'Content-Type': 'application/json',
  ...(SUPA_KEY === 'proxy-injected' ? {} : { Authorization: `Bearer ${SUPA_KEY}` }) };
const supa = (path, opts = {}) =>
  fetch(`${SUPA_URL}/rest/v1/${path}`, { ...opts, headers: { ...supaHeaders, ...(opts.headers || {}) } });

const ISTRUZIONI = `Scrivi guide pratiche per TuttoItalia (tuttoitalia.ch), il portale degli italiani all'estero. Il lettore è un italiano che vive nel paese indicato, spesso da poco: vuole sapere cosa fare, entro quando e a chi rivolgersi. Scrivi una guida per ogni voce che ti dà "elenco", seguendo titolo e traccia.

Metodo:
- Cerca sul web e apri le fonti UFFICIALI (amministrazioni federali e cantonali, enti pubblici, consolati, INPS, Agenzia delle Entrate). Siti privati solo come appoggio, mai come unica fonte di una regola.
- Ogni cifra, soglia o scadenza deve venire da una pagina che hai aperto. Se un dato varia per regione e non lo trovi per tutte, dillo e indica dove si controlla.
- Se una regola è incerta o cambiata di recente, scrivilo in chiaro invece di indovinare.
- Non dare consulenza personale: chiudi indicando quando conviene rivolgersi a un professionista.

Stile: italiano semplice, frasi brevi, parla al lettore con il "tu". Struttura in markdown: un paragrafo iniziale che risponde subito, poi sezioni con titoli "##", elenchi solo per passi o voci parallele, tabelle dove ci sono dati per regione. Lunghezza 600-1200 parole. Niente emoji. Mai il trattino lungo (U+2014). Mai una virgola subito prima o subito dopo "e".

Scrivi un file JSON con una chiave per ogni slug ricevuto:
{"<slug>": {"sommario": "una o due frasi per l'anteprima", "corpo": "la guida in markdown", "fonti": ["url di ogni pagina ufficiale usata"], "regioni": ["sigle delle regioni o cantoni a cui si applica"] oppure null se vale per tutto il paese, "dubbi": "cosa il revisore deve controllare con più attenzione, o null"}}`;

// Rete di sicurezza sui testi: niente trattino lungo, niente virgola attaccata a "e".
const EM = String.fromCharCode(0x2014);
function pulisci(v) {
  if (v == null) return null;
  const t = String(v).replace(new RegExp(`\\s*${EM}\\s*`, 'g'), ': ')
    .replace(/,(\s+)(e|ed|und|and|et)\b/g, '$1$2').replace(/\b(e|ed|und|and|et),/g, '$1').trim();
  return t || null;
}

const NOMI_PAESE = { CH: 'Svizzera', DE: 'Germania', FR: 'Francia', BE: 'Belgio', GB: 'Regno Unito', ES: 'Spagna' };

function valida(out) {
  const corpo = pulisci(out.corpo);
  const fonti = (Array.isArray(out.fonti) ? out.fonti : []).filter((u) => /^https?:\/\//.test(u));
  if (!corpo || corpo.split(/\s+/).length < 300) throw new Error('guida troppo corta o vuota');
  if (!fonti.length) throw new Error('nessuna fonte: la guida non entra');
  const regioni = Array.isArray(out.regioni) && out.regioni.length
    ? out.regioni.map((r) => String(r).toUpperCase().replace(/^[A-Z]{2}-/, '')).filter((r) => /^[A-Z0-9]{2,3}$/.test(r))
    : null;
  const dubbi = pulisci(out.dubbi);
  return {
    sommario: pulisci(out.sommario),
    // I dubbi per il revisore restano in testa al testo in revisione: si tolgono prima di pubblicare.
    corpo: dubbi ? `> **Da controllare in revisione:** ${dubbi}\n\n${corpo}` : corpo,
    fonti,
    cantoni: regioni,
    stato: 'in_revisione',
    ricontrollo_entro: traUnAnno,
  };
}

async function daScrivere() {
  const campi = 'select=id,slug,titolo,traccia,paesi,servizi!inner(nome,stato)';
  const q = SOLO
    ? `guide?${campi}&slug=eq.${encodeURIComponent(SOLO)}&stato=eq.bozza`
    : `guide?${campi}&stato=eq.bozza&corpo=is.null&servizi.stato=in.(in_preparazione,lanciato)&order=created_at`;
  const r = await supa(q);
  if (r.status === 404) throw new Error('tabella guide mancante: esegui supabase/servizi.sql');
  if (!r.ok) throw new Error(`lettura guide ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).slice(0, SOLO ? 1 : PER_GIRO);
}

async function elenco() {
  return (await daScrivere()).map((g) => ({
    slug: g.slug,
    titolo: g.titolo,
    traccia: g.traccia || g.titolo,
    servizio: g.servizi.nome,
    paese: (g.paesi && g.paesi.length === 1) ? (NOMI_PAESE[g.paesi[0]] || g.paesi[0])
      : 'qualunque paese (pratiche verso l\'Italia)',
  }));
}

async function importa(file) {
  const dati = JSON.parse(fs.readFileSync(file, 'utf8').match(/\{[\s\S]*\}/)[0]);
  let scritte = 0;
  for (const [slugGuida, out] of Object.entries(dati)) {
    const r = await supa(`guide?select=id,stato&slug=eq.${encodeURIComponent(slugGuida)}`);
    if (!r.ok) throw new Error(`lettura guida ${r.status}`);
    const [g] = await r.json();
    if (!g) { console.warn(`  ? ${slugGuida}: non e' in scaletta, saltata`); continue; }
    if (g.stato !== 'bozza') { console.warn(`  ? ${slugGuida}: e' gia' ${g.stato}, non la tocco`); continue; }
    let riga;
    try {
      riga = valida(out || {});
    } catch (e) {
      console.error(`  ✗ ${slugGuida}: ${e.message}`);
      continue;   // una guida che non regge non blocca le altre
    }
    console.log(`  · ${slugGuida}: ${riga.corpo.split(/\s+/).length} parole, ${riga.fonti.length} fonti`);
    if (DRY_RUN) continue;
    const up = await supa(`guide?id=eq.${g.id}&stato=eq.bozza`, { method: 'PATCH', body: JSON.stringify(riga) });
    if (!up.ok) throw new Error(`aggiornamento guida ${up.status}: ${(await up.text()).slice(0, 200)}`);
    scritte++;
  }
  console.log(DRY_RUN ? '  DRY_RUN: niente scritto.' : `✓ Fatto: guide passate in revisione: ${scritte}`);
}

(async () => {
  if (cmd === 'istruzioni') return console.log(ISTRUZIONI);
  if (!SUPA_URL || !SUPA_KEY) {
    console.error('✗ Missing env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY');
    process.exit(1);
  }
  if (cmd === 'elenco') return console.log(JSON.stringify(await elenco(), null, 2));
  if (cmd === 'importa' && arg) return importa(arg);
  console.error('Uso: node guide-bozze.mjs istruzioni | elenco | importa <file>');
  process.exit(1);
})().catch((e) => { console.error('✗', e.message); process.exit(1); });
