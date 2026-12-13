// Lecture minimale d'un fichier Excel (.xlsx) ou CSV, sans dépendance : retourne un tableau de lignes (tableaux de textes).
'use strict';
const zlib = require('node:zlib');

function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Fichier Excel illisible.');
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let k = 0; k < n; k++) {
    const meth = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8');
    const lstart = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const data = buf.slice(lstart, lstart + csize);
    files[name] = () => (meth === 0 ? data : zlib.inflateRawSync(data)).toString('utf8');
    p += 46 + nlen + elen + clen;
  }
  return files;
}

const ent = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
const texte = (xml) => ent([...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(''));
function col(ref) { let n = 0; for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; }

function lireXlsx(buf) {
  const f = unzip(buf);
  const shared = f['xl/sharedStrings.xml'] ? [...f['xl/sharedStrings.xml']().matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texte(m[1])) : [];
  // Première feuille selon le classeur
  let chemin = 'xl/worksheets/sheet1.xml';
  try {
    const wb = f['xl/workbook.xml'](); const rels = f['xl/_rels/workbook.xml.rels']();
    const rid = (wb.match(/<sheet [^>]*r:id="([^"]+)"/) || [])[1];
    const tgt = rid && (rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${rid}"`)) || []);
    const t = tgt && (tgt[1] || tgt[2]);
    if (t) chemin = t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, '');
  } catch { /* feuille 1 */ }
  if (!f[chemin]) throw new Error('Feuille introuvable dans le fichier.');
  const rows = [];
  for (const r of f[chemin]().matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of r[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1], inner = c[2] || '';
      const ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1];
      const type = (attrs.match(/t="(\w+)"/) || [])[1];
      const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      let val = '';
      if (type === 's') val = shared[Number(v)] || '';
      else if (type === 'inlineStr') val = texte(inner);
      else if (v !== undefined) val = ent(v);
      row[ref ? col(ref) : row.length] = val;
    }
    rows.push(Array.from(row, (x) => (x === undefined ? '' : String(x).trim())));
  }
  return rows;
}

function lireCsv(s) {
  s = s.replace(/^﻿/, '');
  // Séparateur le plus fréquent de la première ligne : tabulation (exports Meta), point-virgule ou virgule
  const l1 = s.split('\n')[0]; const nb = (c) => l1.split(c).length - 1;
  const sep = nb('\t') > Math.max(nb(';'), nb(',')) ? '\t' : nb(';') > nb(',') ? ';' : ',';
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cur.trim()); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cur.trim()); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur.trim()); rows.push(row); }
  return rows;
}

/** Date Excel (numéro de série) ou texte → AAAA-MM-JJ, sinon '' */
function dateIso(v) {
  const t = String(v || '').trim();
  if (!t) return '';
  if (/^\d{4,5}(\.\d+)?$/.test(t)) { const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(t)) * 864e5); return d.toISOString().slice(0, 10); }
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/); if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
  return '';
}

function lire(buf, nom) {
  if (buf[0] === 0x50 && buf[1] === 0x4b) return lireXlsx(buf);
  if (/\.xlsx?$/i.test(nom || '') && buf[0] !== 0x50) throw new Error('Ce fichier Excel est dans un ancien format (.xls). Enregistrez-le en .xlsx ou en .csv.');
  // Les exports de Meta sont en UTF-16 (marque FF FE au début)
  if (buf[0] === 0xff && buf[1] === 0xfe) return lireCsv(buf.slice(2).toString('utf16le'));
  if (buf[0] === 0xfe && buf[1] === 0xff) { const b = Buffer.from(buf.slice(2)); b.swap16(); return lireCsv(b.toString('utf16le')); }
  return lireCsv(buf.toString('utf8'));
}

module.exports = { lire, dateIso };
