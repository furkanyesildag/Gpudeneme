#!/usr/bin/env node
/* ------------------------------------------------------------------ */
/*  MODEL TARAMA                                                       */
/*                                                                     */
/*  Model veritabanı elle bakılmazsa haftalar içinde eskiyor. Bu betik */
/*  HuggingFace'te trend olan metin üretimi modellerini çeker, hangisi */
/*  veritabanında yok gösterir ve seçilenler için hazır kayıt üretir.  */
/*                                                                     */
/*  Kullanım:                                                          */
/*    npm run model-tara                     → eksikleri listele       */
/*    npm run model-tara -- --limit 100      → daha geniş tara         */
/*    npm run model-tara -- --uret Qwen/X    → o depo için kayıt üret  */
/*    npm run model-tara -- --uret-hepsi     → listedekilerin hepsi    */
/*                                                                     */
/*  Üretilen kaydı src/data/models.js içine elle yapıştır: `ad`,       */
/*  `aile` ve `not` alanlarını gözden geçirmek gerekir — bunlar        */
/*  otomatikleştirilemez, editoryal karardır.                          */
/* ------------------------------------------------------------------ */

import { readFileSync } from "node:fs";
import { MODELS } from "../src/data/models.js";
import { konfigdenKV, aktifParametre, mtpSayisi, parametreSayisi } from "../src/hf.js";

const API = "https://huggingface.co/api/models";
const arg = (ad, varsayilan = null) => {
  const i = process.argv.indexOf(ad);
  return i >= 0 ? (process.argv[i + 1] ?? true) : varsayilan;
};
const bayrak = (ad) => process.argv.includes(ad);

/* Türev/kuantize depolar taranmaz: bunlar taban modelin kopyasıdır ve
   veritabanına ayrı satır olarak girmeleri listeyi şişirir. */
const ATLA = /GGUF|AWQ|GPTQ|MLX|EXL\d|-bnb|int4|4bit|8bit|abliterat|uncensor|OBLITER|imatrix|Heretic|Unleashed|-w4|-w8|NVFP4$|-FP8$|onnx|ONNX|Distill-GGUF|draft|eagle|dspark|dflash/i;
/* Metin üretimi olmayan işler */
const METIN_DISI = /TTS|ASR|whisper|OCR|embed|rerank|diffus|video|image|audio|speech|vision-encoder|guard|reward|classifier/i;

const jget = async (u) => {
  const r = await fetch(u);
  if (!r.ok) throw new Error(`HTTP ${r.status} — ${u}`);
  return r.json();
};

/* ---- bir depoyu tam kayda çevir ---- */
async function kayitUret(repo) {
  const bilgi = await jget(`${API}/${repo}?expand[]=safetensors&expand[]=cardData&expand[]=gated&expand[]=pipeline_tag`);
  let cfg;
  try {
    cfg = await (await fetch(`https://huggingface.co/${repo}/raw/main/config.json`)).json();
  } catch {
    throw new Error(`${repo}: config.json okunamadı`);
  }
  const tot = parametreSayisi(bilgi.safetensors);
  if (!tot) throw new Error(`${repo}: parametre sayısı bulunamadı`);

  const kv = konfigdenKV(cfg);
  if (!kv) throw new Error(`${repo}: KV geometrisi çıkarılamadı`);

  const t = cfg.text_config || cfg.language_config || cfg.llm_config || cfg;
  const tp = Math.round((tot / 1e9) * 10) / 10;
  const ap = Math.round(aktifParametre(cfg, tp) * 10) / 10;
  const ctx = Math.round((t.max_position_embeddings || t.model_max_length || 32768) / 1024);
  const lis =
    bilgi.cardData?.license_name ||
    (Array.isArray(bilgi.cardData?.license) ? bilgi.cardData.license[0] : bilgi.cardData?.license) ||
    "belirtilmemiş";
  const mtp = mtpSayisi(cfg);
  const vl = !!(cfg.vision_config || cfg.audio_config);
  const id = repo.split("/")[1].toLowerCase().replace(/[.\-]/g, "_").slice(0, 34);

  const alanlar = [
    `id: ${JSON.stringify(id)}`,
    `ad: ${JSON.stringify(repo.split("/")[1])}`,
    `aile: "GÖZDEN GEÇİR"`,
    `tp: ${tp}`, `ap: ${ap}`, `ctx: ${ctx}`,
    `lis: ${JSON.stringify(lis)}`,
    `hf: ${JSON.stringify(repo)}`,
    `kv: { e: ${kv.e}, L: ${kv.L}, sw: ${kv.sw}, w: ${kv.w}, Lt: ${kv.Lt}${kv.es ? `, es: ${kv.es}` : ""} }`,
  ];
  if (mtp) alanlar.push(`mtp: ${mtp}`);
  if (vl) alanlar.push("vl: true");
  if (bilgi.gated) alanlar.push("gated: true");
  return `  { ${alanlar.join(", ")} },`;
}

/* ---- ana akış ---- */
const limit = Number(arg("--limit", 60));
const uretHepsi = bayrak("--uret-hepsi");
const tekRepo = arg("--uret");

if (typeof tekRepo === "string") {
  console.log(await kayitUret(tekRepo));
  process.exit(0);
}

const db = readFileSync("src/data/models.js", "utf8");
console.log(`HuggingFace'te trend olan ilk ${limit} metin üretimi modeli taranıyor…\n`);

/* Yeni büyük modellerin çoğu görsel girişli olduğu için image-text-to-text
   etiketiyle yayımlanıyor; yalnızca text-generation'a bakmak onları kaçırır. */
const trend = [];
for (const etiket of ["text-generation", "image-text-to-text", "any-to-any"])
  for (const m of await jget(`${API}?sort=trendingScore&direction=-1&limit=${limit}&pipeline_tag=${etiket}`))
    if (!trend.some((x) => x.id === m.id)) trend.push(m);

const eksik = trend.filter((m) => {
  if (ATLA.test(m.id) || METIN_DISI.test(m.id)) return false;
  if ((m.createdAt || "") < "2026-01") return false; // eski nesil ilgi çekmiyor
  return !db.includes(`"${m.id}"`);
});

console.log(`veritabanında ${MODELS.length} model var.`);
console.log(`trend listesinde olup veritabanında OLMAYAN: ${eksik.length}\n`);

if (!eksik.length) {
  console.log("✓ Veritabanı güncel görünüyor.");
  process.exit(0);
}

for (const m of eksik) {
  console.log(
    `  ${m.id.padEnd(52)} beğeni ${String(m.likes || 0).padStart(5)} · indirme ${String(m.downloads || 0).padStart(9)} · ${(m.createdAt || "").slice(0, 10)}`
  );
}

if (!uretHepsi) {
  console.log(`\nKayıt üretmek için:  npm run model-tara -- --uret <org/model>`);
  console.log(`Hepsi için:          npm run model-tara -- --uret-hepsi`);
  process.exit(0);
}

console.log("\n/* --- src/data/models.js içine yapıştır, sonra ad/aile/not alanlarını düzelt --- */");
for (const m of eksik) {
  try {
    console.log(await kayitUret(m.id));
  } catch (e) {
    console.log(`  // ${m.id}: ${e.message}`);
  }
}
