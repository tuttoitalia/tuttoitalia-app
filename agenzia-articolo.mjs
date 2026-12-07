// ============================================================
// agenzia-articolo.mjs: articolo settimanale di agenzia.tuttoitalia.ch scritto da
// un'attivita' Claude Code (abbonamento) invece che dall'API
// ============================================================
//   node agenzia-articolo.mjs prompt          regole + titoli gia' pubblicati
//   node agenzia-articolo.mjs controlla <f>   controlla il file e lo prepara
// Il file pronto (articolo-agenzia.json) va sul ramo `articolo-agenzia` di questo
// repository: il venerdi' alle 07:00 UTC il workflow di agenzia-tuttoitalia lo scarica
// (raw.githubusercontent.com), lo pubblica e fa il ping IndexNow. Le regole sono copiate
// da agenzia-tuttoitalia/news/weekly-article.mjs: se cambiano la', vanno cambiate qui.
// ============================================================
import fs from 'node:fs';

const CATS = ['SEO','GEO','AI','Performance','Dati','Privacy','Design','Conversione','Accessibilità','UX','Social','Video','Email','Marketing','Local','Tecnologia','Sicurezza','Fiducia','Sostenibilità','Contenuti','Automazione','Strategia','E-commerce','Branding','Analytics','Mobile','Copywriting','Advertising','Community','Fotografia']
const SITE = 'https://agenzia.tuttoitalia.ch';
const oggi = new Date().toISOString().slice(0, 10);

const SYSTEM = `Sei un redattore dello studio di comunicazione Tuttoitalia (agenzia.tuttoitalia.ch). Scrivi UN articolo per la sezione News su un trend attuale e concreto del web o del marketing digitale, utile a piccole e medie imprese.

Voce umana, concreta, pacata. REGOLE FERREE:
- MAI il trattino lungo (em dash, il carattere U+2014), in nessuna lingua e in nessun campo. Usa virgole, due punti o parentesi, oppure spezza la frase.
- MAI una virgola prima della congiunzione: niente ", e" ", ed" ", und" ", and" ", et".
- Niente emoji.
- Nessun riferimento all'intelligenza artificiale come autore o strumento con cui scrivi il testo (puoi parlare di AI come argomento del pezzo).
- Evita parole gonfie come "imperdibile" o "rivoluzionario".

Scrivi in 4 lingue reali e naturali: italiano (it), tedesco (de), francese (fr), inglese (en). Non traduzioni meccaniche: adatta il tono a ogni lingua. Per ogni lingua fornisci:
- title: titolo breve e concreto.
- excerpt: una frase che invoglia a leggere.
- body: HTML. Usa APICI SINGOLI per gli attributi (esempio: <p class='lead-p'>). Struttura: un <p class='lead-p'>frase di apertura</p>, poi uno o due <p>, un <h2>sottotitolo</h2>, altri uno o due <p>, e chiudi con <p><strong>Come lo facciamo noi:</strong> ...</p> che lega il trend allo studio Tuttoitalia. Circa 300 parole per lingua.

REGOLA JSON CRITICA: non usare MAI il carattere doppio apice (") dentro i valori title, excerpt e body. Negli attributi HTML usa apici singoli (class='lead-p'). Per virgolette o citazioni nel testo usa « » oppure apici singoli. Il doppio apice deve comparire solo come delimitatore delle stringhe JSON.

`;

async function giaPubblicati() {
  const html = await (await fetch(`${SITE}/news`)).text();
  const titoli = [...html.matchAll(/<h2>([^<]+)/g)].map((m) => m[1].trim());
  const xml = await (await fetch(`${SITE}/sitemap.xml`)).text();
  const slug = [...new Set([...xml.matchAll(/news\/(?:(?:de|fr|en)\/)?([a-z0-9-]+)<\/loc>/g)].map((m) => m[1]).filter((x) => !['de', 'fr', 'en'].includes(x)))];
  return { titoli, slug };
}

async function prompt() {
  const { titoli, slug } = await giaPubblicati();
  console.log(SYSTEM);
  console.log(`Data di oggi: ${oggi}. L'articolo esce domani (venerdi').

Scegli UN trend NON ancora trattato. Titoli gia' pubblicati (non ripetere questi argomenti):
${titoli.map((t) => '- ' + t).join('\n')}

Slug gia' usati (non riusarli): ${slug.join(', ')}

Il campo "cats" deve contenere da 1 a 3 valori scelti SOLO tra queste chiavi: ${CATS.join(', ')}.

Consegna: un file JSON {"slug": "kebab-case-nuovo", "cats": [...], "tr": {"it": {"title","excerpt","body"}, "de": {...}, "fr": {...}, "en": {...}}}.`);
}

function controlla(file) {
  const art = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errori = [];
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(art.slug || '')) errori.push('slug non in kebab-case');
  if (!Array.isArray(art.cats) || !art.cats.length || art.cats.length > 3 || art.cats.some((c) => !CATS.includes(c))) errori.push('cats non valide');
  for (const l of ['it', 'de', 'fr', 'en']) {
    const t = art.tr?.[l];
    if (!t?.title || !t?.excerpt || !t?.body) { errori.push(`manca la lingua ${l}`); continue; }
    const tutto = t.title + t.excerpt + t.body;
    if (tutto.includes('\u2014')) errori.push(`trattino lungo in ${l}`);
    if (/,\s+(e|ed|und|and|et)\b/.test(tutto.replace(/<[^>]+>/g, ''))) errori.push(`virgola prima della congiunzione in ${l}`);
    if (!t.body.includes("class='lead-p'")) errori.push(`manca il paragrafo lead-p in ${l}`);
    if (t.body.includes('"')) errori.push(`doppi apici nel body ${l} (usare apici singoli)`);
  }
  if (errori.length) { console.error('✗ ' + errori.join('\n✗ ')); process.exit(1); }
  fs.writeFileSync('articolo-agenzia.json', JSON.stringify({ data: oggi, articolo: art }, null, 1));
  console.log(`✓ Pronto: articolo-agenzia.json (${art.slug}, ${art.tr.it.title})`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'prompt') await prompt();
else if (cmd === 'controlla' && arg) controlla(arg);
else { console.error('Uso: node agenzia-articolo.mjs prompt | controlla <file>'); process.exit(1); }
