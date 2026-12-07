// ============================================================
// siti-sessione.mjs: lettura dei siti eventi fatta da una sessione Claude Code
// ============================================================
// Dal 7.12.2026 l'estrazione degli eventi dai siti generici (agenzie, sale)
// non passa piu' dall'API di Claude: la fa un'attivita' programmata di Claude
// Code, che gira sull'abbonamento. Questo script le da' gli attrezzi:
//
//   node siti-sessione.mjs elenco          siti da rileggere (JSON)
//   node siti-sessione.mjs istruzioni      regole di estrazione
//   node siti-sessione.mjs scarica <url>   testo della pagina (anche siti in JavaScript)
//   node siti-sessione.mjs importa <file>  salva gli eventi estratti in Supabase
//
// Il file da importare: { "<id sito>": { "eventi": [...] } | { "errore": "..." } }
// Gli eventi finiscono in impostazioni.eventi_siti; il monitor orario
// (monitor-eventi.mjs) li filtra e li mette in coda come sempre.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (nel cloud: proxy-injected).
// Flag: DRY_RUN=1, FORZA_SITI=1 (elenco con tutti i siti attivi)
// ============================================================

import fs from 'node:fs';
import { ticketcorner, pertinente } from './fonti.mjs';
import {
  leggiFonti, salvaEsiti, daControllare, scaricaTesto, ISTRUZIONI,
  normalizzaEventi, salvaEventiSessione,
} from './fonti-siti.mjs';

const DRY_RUN = ['1', 'true'].includes(String(process.env.DRY_RUN));
const [cmd, arg] = process.argv.slice(2);

async function scarica(url) {
  // Le pagine artista di Ticketcorner non rispondono ai bot: date dall'API Eventim
  const tc = url.match(/ticketcorner\.ch\/(?:[a-z]{2}\/)?artist\/([^/?#]+)/);
  if (tc) {
    const nome = decodeURIComponent(tc[1]).replace(/-/g, ' ');
    const ev = (await ticketcorner(nome)).filter((e) => pertinente(e, nome));
    return ev.map((e) => `${e.nome} | ${e.dataIso} ${e.ora || ''} | ${e.citta || ''} | ${e.venue || ''} | [link:${e.ticketUrl}] [img:${e.img || ''}]`).join('\n');
  }
  return scaricaTesto(url);
}

async function importa(file) {
  const dati = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { fonti } = await leggiFonti();
  const ora = new Date().toISOString();
  const perFonte = {};
  const esiti = {};
  for (const [id, r] of Object.entries(dati)) {
    const f = fonti.find((x) => x.id === id);
    if (!f) { console.warn(`  ? ${id}: non e' fra le fonti, saltato`); continue; }
    if (r.errore) {
      console.log(`  ✗ ${id}: ${r.errore}`);
      esiti[id] = { data: ora, esito: 'errore', errore: String(r.errore).slice(0, 200) };
      continue;
    }
    const eventi = normalizzaEventi(Array.isArray(r.eventi) ? r.eventi : [], f);
    const italiani = eventi.filter((e) => e.italiano || e.tuttiItaliani).length;
    console.log(`  · ${id}: ${eventi.length} eventi, ${italiani} italiani`);
    perFonte[id] = { data: ora, eventi };
    esiti[id] = { data: ora, esito: 'ok', trovati: eventi.length, italiani };
  }
  if (DRY_RUN) { console.log('  DRY_RUN: niente scritto.'); return; }
  if (Object.keys(perFonte).length) await salvaEventiSessione(perFonte);
  if (Object.keys(esiti).length) await salvaEsiti(esiti);
  console.log(`✓ Salvati ${Object.keys(perFonte).length} siti, ${Object.keys(esiti).length} esiti`);
}

(async () => {
  if (cmd === 'istruzioni') return console.log(ISTRUZIONI);
  if (cmd === 'scarica' && arg) return console.log(await scarica(arg));
  if (cmd === 'elenco') {
    const { fonti } = await leggiFonti();
    const siti = fonti.filter((f) => daControllare(f))
      .map(({ id, nome, url, tutti_italiani }) => ({ id, nome, url, tutti_italiani: !!tutti_italiani }));
    return console.log(JSON.stringify(siti, null, 2));
  }
  if (cmd === 'importa' && arg) return importa(arg);
  console.error('Uso: node siti-sessione.mjs elenco | istruzioni | scarica <url> | importa <file>');
  process.exit(1);
})().catch((e) => { console.error('✗', e.message); process.exit(1); });
