// ============================================================
// monitor-eventi.mjs: Monitoraggio eventi di artisti italiani
// ============================================================
// Ogni ora: interroga le piattaforme di ticketing e i promoter,
// tiene solo gli eventi di ARTISTI ITALIANI che si svolgono FUORI
// DALL'ITALIA (Svizzera in primis, poi Europa e resto del mondo:
// è lì che vive il pubblico di Tuttoitalia).
//
// NON pubblica: deposita quello che trova nella coda `eventi_proposti`, che
// il pannello mostra in "Nuovi eventi da aggiungere". L'evento finisce sul
// calendario solo quando Cirano lo aggiunge da li'. Prima il monitor creava
// tutto da se' su Base44, e ogni errore di riconoscimento diventava una scheda
// pubblica da rincorrere.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (dal 19.10.2026 il calendario si legge da Supabase:
//      Base44 si spegne il 25.10.2026)
// Flag: DRY_RUN=1     -> non scrive nulla, mostra solo cosa farebbe
//       SOLO_CH=1     -> limita ai soli eventi in Svizzera
//       SLICE=n       -> forza lo scaglione di watchlist (default: ora corrente)
// ============================================================

import fs from 'node:fs';
import {
  FONTI_CATALOGO, FONTI_WATCHLIST, pertinente, cittaSvizzera,
  mononomeIsolato, isPacchetto, fetchT, withRetry,
} from './fonti.mjs';
import { leggiFonti, salvaEsiti, daControllare, leggiSito, leggiEventiSessione } from './fonti-siti.mjs';
// Siti generici: di norma li legge la sessione Claude Code programmata (abbonamento,
// siti-sessione.mjs); SITI_DA_SESSIONE=0 torna all'estrazione via API.
const SITI_DA_SESSIONE = process.env.SITI_DA_SESSIONE !== '0';

const SUPA_URL = process.env.SUPABASE_URL;
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DRY_RUN = ['1', 'true'].includes(String(process.env.DRY_RUN));
const SOLO_CH = ['1', 'true'].includes(String(process.env.SOLO_CH));

if (!SUPA_URL || !SUPA_KEY) {
  console.error('✗ Missing env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

// Quanti scaglioni per coprire tutta la watchlist (1 all'ora -> giro completo in 6 ore)
const SCAGLIONI = 6;
const SLICE = process.env.SLICE ? Number(process.env.SLICE) : new Date().getUTCHours() % SCAGLIONI;

// ─── Helper ───────────────────────────────────────────────────
const norm = (s) => (s || '').toString().toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const clean = (v) => (v === '' || v === undefined ? null : v);
const num = (v) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v !== null ? n : null; };
const bool = (v) => (typeof v === 'boolean' ? v : null);

function zurichOffset(dateStr) {
  const probe = new Date(`${dateStr}T12:00:00Z`);
  const tz = probe.toLocaleString('en-US', { timeZone: 'Europe/Zurich', timeZoneName: 'short' });
  return (tz.includes('CEST') || tz.includes('GMT+2')) ? '+02:00' : '+01:00';
}
function toIso(dateStr, timeStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}/.test(dateStr)) return null;
  const t = (timeStr && /^\d{1,2}:\d{2}/.test(timeStr)) ? timeStr.padStart(5, '0') : '00:00';
  return `${dateStr.slice(0, 10)}T${t}:00${zurichOffset(dateStr)}`;
}

// ─── Calendario attuale (Supabase) ─────────────────────────────
// Prima veniva da Base44 (entita' Evento). Ora il calendario vive in Supabase (tabella
// events, modificata dal gestionale): stessi campi rimappati come li usava chiaviBase44().
async function calendarioEventi() {
  const tutti = [];
  for (let da = 0; ; da += 1000) {
    const r = await withRetry(() => fetchT(
      `${SUPA_URL}/rest/v1/events?select=id,base44_id,title,date,location,venue&deleted_at=is.null&order=id`,
      { headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, Range: `${da}-${da + 999}` } },
    ), 'Supabase calendario');
    if (!r.ok) throw new Error(`lettura calendario ${r.status}`);
    const righe = await r.json();
    tutti.push(...righe.map((e) => ({ id: e.base44_id || e.id, nome: e.title, data_inizio: e.date, luogo: e.location, venue: e.venue })));
    if (righe.length < 1000) break;
  }
  return tutti;
}

// Il monitor non crea piu' eventi su Base44 ne' li rispecchia su Supabase:
// deposita proposte e basta. La creazione avviene dal pannello, in
// /api/admin/eventi/proposte, quando la proposta viene aggiunta.

const supaHeaders = { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json' };

// ─── Coda delle proposte ──────────────────────────────────────
// Tutto quello che il monitor trova passa da qui. Le proposte gia' presenti
// (in qualunque stato: in attesa, aggiunte, scartate) non si ripropongono,
// altrimenti un evento rifiutato tornerebbe a ogni giro.
const PROPOSTE_URL = `${SUPA_URL}/rest/v1/eventi_proposti`;

async function chiaviProposte() {
  const r = await withRetry(() => fetchT(`${PROPOSTE_URL}?select=chiave,stato`, { headers: supaHeaders }), 'lettura proposte');
  // Tabella non ancora creata: si esce senza pubblicare e senza far fallire il
  // workflow. Fallire ogni ora manderebbe una mail di errore all'ora; pubblicare
  // lo stesso tradirebbe il motivo per cui la coda esiste.
  if (r.status === 404 || r.status === 406) return null;
  if (!r.ok) throw new Error(`lettura proposte ${r.status}`);
  const righe = await r.json();
  const per = { tutte: new Set(), inAttesa: 0 };
  for (const p of righe) {
    per.tutte.add(p.chiave);
    if (p.stato === 'in_attesa') per.inAttesa++;
  }
  return per;
}

async function creaProposte(righe) {
  // ignoreDuplicates: se due giri si accavallano, la chiave UNIQUE regge e la
  // seconda insert non fa danni invece di far fallire tutto il lotto.
  const r = await fetchT(`${PROPOSTE_URL}?on_conflict=chiave`, {
    method: 'POST',
    headers: { ...supaHeaders, Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify(righe),
  });
  if (!r.ok) throw new Error(`inserimento proposte ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

// ─── Watchlist ────────────────────────────────────────────────
function caricaWatchlist() {
  const raw = JSON.parse(fs.readFileSync(new URL('./watchlist.json', import.meta.url), 'utf8'));
  const arr = raw.artisti || raw;
  return arr.map((a) => ({
    nome: a.nome, alias: a.alias || [], priorita: a.priorita || 'media',
    chiavi: [a.nome, ...(a.alias || [])].map(norm).filter(Boolean),
  }));
}

// Un evento è "di artista italiano" solo con un riscontro STRETTO.
// Il confronto per sottostringa è inaffidabile e va evitato: in prova aveva
// scambiato "CA7RIEL & Paco Amoroso" per Alessandra Amoroso, "Don Toliver:
// NITROUS" per Nitro, "Jolly & the Flytrap" per Olly e "El Ultimo Regreso"
// di Ricardo Montaner per Ultimo. Nomi brevi come Anna, Olly, Asco, Alfa
// catturano di tutto.
function trovaArtistaItaliano(ev, watchlist) {
  const art = norm(ev.artista);
  const titolo = norm(ev.nome);
  for (const a of watchlist) {
    // 1) il campo artista coincide ESATTAMENTE con il nome o un suo alias
    if (art && a.chiavi.includes(art)) return a.nome;
    // 2) il nome COMPLETO (mai gli alias brevi) compare nel titolo:
    //    prende i tributi ("Eine Hommage an Ludovico Einaudi") senza falsi positivi
    const completo = norm(a.nome);
    if (completo.length >= 8 && (titolo.includes(completo) || art.includes(completo))) return a.nome;
    // 3) mononome corto: solo se resta ISOLATO nel titolo grezzo, altrimenti la
    //    parola che segue è un cognome e l'artista è un omonimo qualsiasi
    //    ("Anna Lipiak", "Blanco White", "Clara Lösel"). Vedi mononomeIsolato.
    if (completo.length < 8 && (mononomeIsolato(a.nome, ev.artista) || mononomeIsolato(a.nome, ev.nome))) return a.nome;
  }
  return null;
}

// ─── Esclusioni permanenti ────────────────────────────────────
// Un evento cancellato a mano dal calendario NON deve tornare al giro dopo.
// Prima mancava del tutto: il dedup guardava solo ciò che era presente su
// Base44, quindi ogni cancellazione veniva annullata entro un'ora. Risultato
// reale: "Anna Lipiak - Klavier" ricreato 4 volte, 22 eventi rimessi online
// dopo che Cirano li aveva tolti.
//
// Due fonti di verità, entrambe consultate prima di creare:
//  a) esclusi.json     : pattern espliciti (artisti omonimi, rassegne indesiderate)
//  b) Supabase deleted_at: ogni evento sparito da Base44 viene soft-deleted dal
//     sync notturno: è il registro automatico di ciò che è stato cancellato.
// L'anno va tolto dal titolo prima di confrontare: la stessa fonte pubblica lo
// stesso concerto ora con l'anno ora senza ("The best of Ennio Morricone" /
// "The best of Ennio Morricone 2027") e senza questa pulizia il doppione passa.
const titoloBase = (nome) => norm(String(nome || '').replace(/\b(19|20)\d{2}\b/g, ''));
const chiaveBlocco = (nome, data) => `${titoloBase(nome)}|${(data || '').slice(0, 10)}`;
const giorniTra = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000);
// Una rassegna che torna ogni anno (Morricone, i festival) deve poter rientrare
// con la nuova edizione: il blocco per solo titolo vale entro questa finestra,
// oltre la quale si presume una nuova edizione e non una riproposta.
const FINESTRA_BLOCCO_GIORNI = 90;

function caricaEsclusi() {
  try {
    const raw = JSON.parse(fs.readFileSync(new URL('./esclusi.json', import.meta.url), 'utf8'));
    return {
      artisti: (raw.artisti || []).map(norm).filter(Boolean),
      titoli: (raw.titoli || []).map(norm).filter(Boolean),
      omonimi: (raw.omonimi || []).map((o) => ({
        artista: norm(o.artista), categorie: (o.categorie || []).map(norm).filter(Boolean),
      })).filter((o) => o.artista && o.categorie.length),
    };
  } catch {
    return { artisti: [], titoli: [], omonimi: [] };
  }
}

// Omonimo riconoscibile solo dal genere: "Bresh" è il rapper genovese ma anche
// una serata latina itinerante con lo stesso identico nome. Il titolo non li
// distingue, la categoria della biglietteria sì (Party, Latini).
function omonimoPerCategoria(ev, artista, esclusi) {
  const cat = (ev.categorie || []).map(norm);
  if (!cat.length) return false;
  const a = norm(artista);
  return esclusi.omonimi.some((o) => o.artista === a && o.categorie.some((c) => cat.includes(c)));
}

async function blocklistSupabase() {
  const chiavi = new Set();
  const perTitolo = new Map();   // titolo senza anno -> date in cui è stato cancellato
  try {
    const r = await withRetry(() => fetchT(
      `${SUPA_URL}/rest/v1/events?select=title,date&deleted_at=not.is.null`,
      { headers: supaHeaders },
    ), 'Supabase blocklist');
    if (!r.ok) throw new Error(`${r.status}`);
    for (const e of await r.json()) {
      if (!e.title) continue;
      chiavi.add(chiaveBlocco(e.title, e.date));
      const t = titoloBase(e.title);
      if (e.date) {
        if (!perTitolo.has(t)) perTitolo.set(t, []);
        perTitolo.get(t).push(e.date.slice(0, 10));
      }
    }
  } catch (e) {
    // Senza blocklist si rischia di resuscitare eventi cancellati: meglio
    // saltare il giro che rifare il danno.
    throw new Error(`blocklist non leggibile, giro annullato: ${e.message}`);
  }
  return { chiavi, perTitolo };
}

// Escluso se la stessa coppia titolo+data è già stata cancellata, oppure se lo
// stesso titolo è stato cancellato per una data vicina: la fonte ripropone lo
// stesso concerto con il nome leggermente diverso ("The best of Ennio Morricone
// 2027") o con la data spostata di qualche giorno. Oltre la finestra si assume
// una nuova edizione: le rassegne annuali devono poter rientrare.
function escluso(ev, artista, blocco, esclusi, titoliVivi) {
  const nome = norm(ev.nome);
  const base = titoloBase(ev.nome);
  if (blocco.chiavi.has(chiaveBlocco(ev.nome, ev.dataIso))) return 'già cancellato (stessa data)';
  // Il blocco largo non vale per una serie che è in calendario di proposito:
  // "The Best Of Ennio Morricone" è un tour di 14 date volute, di cui alcune
  // erano state cancellate solo perché doppie. Lì basta il blocco per data
  // esatta, altrimenti le date nuove del tour non entrerebbero mai più.
  if (!titoliVivi.has(base)) {
    const vicine = blocco.perTitolo.get(base) || [];
    if (vicine.some((d) => giorniTra(d, ev.dataIso) <= FINESTRA_BLOCCO_GIORNI)) return 'già cancellato (stesso titolo, data vicina)';
  }
  if (esclusi.artisti.includes(norm(artista))) return 'artista in esclusi.json';
  if (esclusi.titoli.some((t) => nome.includes(t))) return 'titolo in esclusi.json';
  if (omonimoPerCategoria(ev, artista, esclusi)) return 'omonimo per categoria in esclusi.json';
  return null;
}

// ─── Chiavi di deduplicazione ─────────────────────────────────
// Lo stesso concerto compare su più piattaforme con nomi diversi
// ("Ligabue" / "LIGABUE Certe Notti 2026"), e Ticketcorner lo pubblica
// due volte quando esiste un pacchetto VIP. La chiave robusta è
// artista + data + città.
const chiaveEvento = (artista, dataIso, citta) => `${norm(artista)}|${dataIso}|${norm(citta)}`;

// Due testi indicano la stessa cosa anche quando uno e' l'inizio dell'altro:
// la stessa sala figura come "Stadtcasino" e "Stadtcasino Basel", lo stesso
// concerto come "Angelo Branduardi in DUO con Fabio Valdemarin" e "... -
// Confessioni di un Malandrino". La soglia evita che titoli generici e brevi
// ("Carmen") si aggreghino a qualunque cosa cominci allo stesso modo.
function unoInizioDellAltro(a, b, minimo) {
  const x = norm(a), y = norm(b);
  if (!x || !y || x.length < minimo || y.length < minimo) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

function chiaviBase44(eventi) {
  const perNome = new Set();
  const perArtistaDataCitta = new Set();
  const perDataCitta = new Map();   // data|citta -> [{titolo, venue}] gia' in calendario
  const titoliVivi = new Set();     // serie volute in calendario: vedi escluso()
  for (const e of eventi) {
    if (e.nome) { perNome.add(norm(e.nome)); titoliVivi.add(titoloBase(e.nome)); }
    const d = (e.data_inizio || '').slice(0, 10);
    if (d && e.luogo) {
      perArtistaDataCitta.add(chiaveEvento(e.nome, d, e.luogo));
      // il nome Base44 è spesso "Artista - Titolo": indicizzo anche la sola prima parte
      const primo = String(e.nome || '').split(/[-–—:|]/)[0];
      if (primo) perArtistaDataCitta.add(chiaveEvento(primo, d, e.luogo));
      const k = `${d}|${norm(e.luogo)}`;
      if (!perDataCitta.has(k)) perDataCitta.set(k, []);
      perDataCitta.get(k).push({ titolo: titoloBase(e.nome), venue: e.venue || '' });
    }
  }
  return { perNome, perArtistaDataCitta, perDataCitta, titoliVivi };
}

// Stesso giorno, stessa citta' e (stessa sala oppure titolo che comincia allo
// stesso modo) = evento gia' presente. Copre i casi che il confronto sul nome
// esatto lascia passare: il titolo in calendario corretto a mano (i Morricone
// ripuliti da "- Milano Festival Opera / 311") e la fonte che aggiunge il
// sottotitolo dello spettacolo a un evento gia' inserito (i due Branduardi).
function giaInCalendario(ev, perDataCitta) {
  const lista = perDataCitta.get(`${ev.dataIso}|${norm(ev.citta)}`) || [];
  return lista.some((e) => unoInizioDellAltro(e.venue, ev.venue, 4)
    || unoInizioDellAltro(e.titolo, titoloBase(ev.nome), 12));
}

// ─── Raccolta dalle fonti ─────────────────────────────────────
async function raccogli(watchlist, fonti, salvate, esiti, oggi) {
  const tutti = [];
  const problemi = [];
  // Le fonti spente dal gestionale (/admin/eventi/fonti) non si interrogano.
  // Se l'elenco e' salvato, una piattaforma tolta col cestino non si interroga piu'.
  const spente = new Set(fonti.filter((f) => f.attiva === false).map((f) => f.id));
  const presenti = salvate ? new Set(fonti.map((f) => f.id)) : null;
  const accesa = (nome) => !spente.has(nome) && (!presenti || presenti.has(nome));
  const ora = () => new Date().toISOString();

  // 0a) Siti generici letti dalla sessione Claude Code: eventi salvati in Supabase
  if (SITI_DA_SESSIONE) {
    const perFonte = await leggiEventiSessione().catch((e) => { console.error(`  ✗ eventi_siti: ${e.message}`); return {}; });
    for (const f of fonti.filter((x) => x.tipo === 'sito' && x.attiva !== false)) {
      const ev = (perFonte[f.id]?.eventi || []).map((e) => ({ ...e, tuttiItaliani: !!f.tutti_italiani }));
      if (ev.length) console.log(`  · ${f.id}: ${ev.length} eventi (sito, letto il ${String(perFonte[f.id].data).slice(0, 10)})`);
      tutti.push(...ev);
    }
  }

  // 0b) Siti generici con estrazione via API (solo con SITI_DA_SESSIONE=0)
  for (const f of fonti.filter((x) => !SITI_DA_SESSIONE && daControllare(x))) {
    try {
      const ev = await leggiSito(f, oggi);
      console.log(`  · ${f.id}: ${ev.length} eventi (sito)`);
      tutti.push(...ev);
      esiti[f.id] = { data: ora(), esito: 'ok', trovati: ev.length, italiani: ev.filter((e) => e.italiano || e.tuttiItaliani).length };
    } catch (e) {
      console.error(`  ✗ ${f.id}: ${e.message}`);
      problemi.push(f.id);
      esiti[f.id] = { data: ora(), esito: 'errore', errore: String(e.message).slice(0, 200) };
    }
  }

  // 1) Fonti a catalogo: una richiesta scarica tutto
  for (const [nome, fn] of Object.entries(FONTI_CATALOGO)) {
    if (!accesa(nome)) continue;
    try {
      const ev = await fn();
      console.log(`  · ${nome}: ${ev.length} eventi`);
      tutti.push(...ev);
      esiti[nome] = { data: ora(), esito: 'ok', trovati: ev.length, italiani: 0 };
    } catch (e) {
      console.error(`  ✗ ${nome}: ${e.message}`);
      problemi.push(nome);
      esiti[nome] = { data: ora(), esito: 'errore', errore: String(e.message).slice(0, 200) };
    }
  }

  // 2) Fonti a watchlist: uno scaglione per volta (giro completo in SCAGLIONI ore)
  const scaglione = watchlist.filter((_, i) => i % SCAGLIONI === SLICE);
  console.log(`  · scaglione watchlist ${SLICE + 1}/${SCAGLIONI}: ${scaglione.length} artisti`);
  for (const [nome, fn] of Object.entries(FONTI_WATCHLIST)) {
    if (!accesa(nome)) continue;
    // "Ricontrolla" dal gestionale: giro completo su tutta la watchlist
    const completo = !!fonti.find((f) => f.id === nome)?.ricontrolla;
    const artisti = completo ? watchlist : scaglione;
    let trovati = 0;
    let falliti = 0;
    let ultimoErrore = '';
    for (const art of artisti) {
      try {
        const ev = await fn(art.nome);
        for (const e of ev) {
          if (!pertinente(e, art.nome)) continue;   // scarta gli omonimi
          e.artistaWatchlist = art.nome;
          tutti.push(e);
          trovati++;
        }
      } catch (e) {
        problemi.push(`${nome}/${art.nome}`);
        falliti++;
        ultimoErrore = e.message;
      }
      await new Promise((r) => setTimeout(r, 350));  // educati con i loro server
    }
    console.log(`  · ${nome}: ${trovati} eventi su ${artisti.length} artisti${completo ? ' (giro completo)' : ''}`);
    esiti[nome] = artisti.length && falliti === artisti.length
      ? { data: ora(), esito: 'errore', errore: String(ultimoErrore).slice(0, 200) }
      : { data: ora(), esito: 'ok', trovati, italiani: trovati, artisti: artisti.length, ...(completo ? { completo: true } : {}) };
  }
  return { tutti, problemi };
}

// ─── Main ─────────────────────────────────────────────────────
async function main() {
  const oggi = new Date().toISOString().slice(0, 10);
  console.log(`▶ Monitoraggio eventi ${DRY_RUN ? '(DRY RUN) ' : ''}${SOLO_CH ? '[solo CH] ' : ''}| ${new Date().toISOString()}`);

  const watchlist = caricaWatchlist();
  console.log(`  watchlist: ${watchlist.length} artisti italiani`);

  const esistenti = await calendarioEventi();
  const { perNome, perArtistaDataCitta, perDataCitta, titoliVivi } = chiaviBase44(esistenti);
  console.log(`  calendario: ${esistenti.length} eventi già presenti`);

  const esclusi = caricaEsclusi();
  const proposte = await chiaviProposte();
  if (!proposte) {
    console.log('\n⚠ La coda non esiste ancora: manca la tabella eventi_proposti.');
    console.log('  Lanciare schema_eventi_proposti.sql nella console SQL di Supabase.');
    console.log('  Fino ad allora il monitor non pubblica nulla, per scelta.');
    return;
  }
  console.log(`  coda proposte: ${proposte.tutte.size} gia' viste, ${proposte.inAttesa} in attesa di decisione`);
  const blocco = await blocklistSupabase();
  console.log(`  esclusioni: ${blocco.chiavi.size} eventi cancellati a mano + ${esclusi.artisti.length} artisti e ${esclusi.titoli.length} titoli in esclusi.json`);

  const { fonti, salvate } = await leggiFonti();
  const esiti = {};
  const { tutti, problemi } = await raccogli(watchlist, fonti, salvate, esiti, oggi);
  console.log(`\n  raccolti ${tutti.length} eventi grezzi da ${Object.keys(FONTI_CATALOGO).length + Object.keys(FONTI_WATCHLIST).length} fonti`);

  // ── Filtri: artista italiano, fuori dall'Italia, data futura, dati minimi ──
  const visti = new Set();
  const candidati = [];
  const scarti = { nonItaliano: 0, inItalia: 0, passato: 0, incompleto: 0, giaPresente: 0, doppione: 0, pacchetto: 0, escluso: 0, giaProposto: 0 };
  const bloccati = [];

  for (const ev of tutti) {
    if (!ev.dataIso || !ev.citta || !ev.nome) { scarti.incompleto++; continue; }
    if (ev.dataIso < oggi) { scarti.passato++; continue; }
    // pacchetti VIP/hospitality: sono extra di biglietteria, non eventi
    if (isPacchetto(ev.nome)) { scarti.pacchetto++; continue; }

    const artista = ev.artistaWatchlist || trovaArtistaItaliano(ev, watchlist) || (
      // i promoter italiani hanno un roster tutto italiano: mi fido della fonte
      ['vivoconcerti', 'friendsandpartners'].includes(ev.fonte) ? ev.artista : null
    ) || (
      // siti generici: agenzia di sole proposte italiane, oppure Claude ha
      // riconosciuto artista o interpreti italiani
      (ev.tuttiItaliani || ev.italiano) ? (ev.artista || ev.nome) : null
    );
    if (!artista) { scarti.nonItaliano++; continue; }
    // eventi italiani riconosciuti per piattaforma a catalogo (colonna del gestionale)
    if (esiti[ev.fonte] && ev.fonte in FONTI_CATALOGO && esiti[ev.fonte].esito === 'ok') esiti[ev.fonte].italiani++;

    // cancellato a mano in passato: non si ripropone
    const motivo = escluso(ev, artista, blocco, esclusi, titoliVivi);
    if (motivo) { scarti.escluso++; bloccati.push(`${ev.nome} (${motivo})`); continue; }

    // Il pubblico di Tuttoitalia vive fuori dall'Italia: le date italiane non servono
    const inCH = !!cittaSvizzera(ev.citta) || ev.paese === 'Svizzera';
    if (ev.paese === 'Italia' && !inCH) { scarti.inItalia++; continue; }
    if (SOLO_CH && !inCH) { scarti.inItalia++; continue; }

    const k = chiaveEvento(artista, ev.dataIso, ev.citta);
    if (visti.has(k)) { scarti.doppione++; continue; }          // doppione fra fonti diverse
    if (perArtistaDataCitta.has(k) || perNome.has(norm(ev.nome))
        || giaInCalendario(ev, perDataCitta)) { scarti.giaPresente++; continue; }
    // gia' proposto in un giro precedente: in attesa, aggiunto o scartato che sia
    if (proposte.tutte.has(k)) { scarti.giaProposto++; continue; }
    visti.add(k);
    candidati.push({ ...ev, artista, inCH });
  }

  if (Object.keys(esiti).length && !DRY_RUN) await salvaEsiti(esiti);

  candidati.sort((a, b) => (b.inCH - a.inCH) || a.dataIso.localeCompare(b.dataIso));
  console.log(`  candidati NUOVI: ${candidati.length}  (di cui in Svizzera: ${candidati.filter((c) => c.inCH).length})`);
  console.log(`  scartati -> non italiani:${scarti.nonItaliano} in Italia:${scarti.inItalia} passati:${scarti.passato} incompleti:${scarti.incompleto} già in calendario:${scarti.giaPresente} doppioni:${scarti.doppione} pacchetti:${scarti.pacchetto} esclusi:${scarti.escluso} gia' in coda:${scarti.giaProposto}`);
  if (bloccati.length) {
    console.log('  non riproposti perché cancellati a mano:');
    for (const b of [...new Set(bloccati)].slice(0, 25)) console.log(`    · ${b.slice(0, 90)}`);
  }

  // ── Deposito in coda ──
  // Il calendario pubblico non si tocca: qui si scrive solo la proposta.
  // La creazione su Base44 avviene dal pannello, quando Cirano la aggiunge.
  let proposti = 0;
  const errori = problemi.length;
  const perOutreach = [];

  const righe = candidati.map((c) => ({
    chiave: chiaveEvento(c.artista, c.dataIso, c.citta),
    nome: c.nome,
    data_evento: c.dataIso,
    ora: c.ora || null,
    citta: c.citta,
    venue: c.venue || null,
    paese: c.paese || (c.inCH ? 'Svizzera' : null),
    descrizione: c.descrizione || null,
    poster_url: c.img || null,
    ticket_url: c.ticketUrl || null,
    artista: c.artista,
    fonte: c.fonte || null,
    organizzatore: c.organizzatore || null,
    geo_lat: c.lat ?? null,
    geo_lng: c.lon ?? null,
    in_svizzera: !!c.inCH,
    stato: 'in_attesa',
  }));

  for (const c of candidati) {
    console.log(`  ＋${DRY_RUN ? ' [DRY]' : ''} ${c.dataIso} | ${c.artista.slice(0, 24).padEnd(24)} | ${(c.citta || '').padEnd(11)} | ${(c.venue || '-').slice(0, 26).padEnd(26)} | ${c.fonte}${c.organizzatore ? ' / ' + c.organizzatore : ''}`);
    perOutreach.push({ evento: c.nome, data: c.dataIso, citta: c.citta, organizzatore: c.organizzatore || c.fonte });
  }

  if (righe.length && !DRY_RUN) {
    // Un lotto solo: o entrano tutte o nessuna, cosi' non restano proposte
    // a meta' da riconciliare al giro dopo.
    await creaProposte(righe);
  }
  proposti = righe.length;

  // ── Riepilogo per l'outreach commerciale ──
  if (perOutreach.length) {
    const perOrg = {};
    for (const o of perOutreach) (perOrg[o.organizzatore] ||= []).push(o);
    console.log('\n── Da segnalare agli organizzatori ──');
    for (const [org, lista] of Object.entries(perOrg)) {
      console.log(`  ${org}: ${lista.length} eventi (${lista.slice(0, 3).map((l) => l.evento?.slice(0, 30)).join(', ')}${lista.length > 3 ? ', …' : ''})`);
    }
  }

  const inCodaOra = proposte.inAttesa + proposti;
  console.log(`\n✓ Fatto: proposti:${proposti} · in attesa di decisione:${inCodaOra} · errori:${errori}`);
  if (inCodaOra) console.log('  da rivedere in my.tuttoitalia.ch/admin/eventi/proposte');
}

main().catch((e) => { console.error('✗ Fatale:', e.message); process.exit(1); });
