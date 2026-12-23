/* ------------------------------------------------------------------ */
/*  HUGGINGFACE ANALİZÖRÜ                                              */
/*                                                                     */
/*  Kullanıcı bir HF linki (veya "org/model" yolu) verdiğinde:         */
/*    1) API'den depo verisi + safetensors parametre sayımı            */
/*    2) config.json'dan gerçek KV geometrisi                          */
/*  çekilip simülasyonun anlayacağı bir model kaydına çevrilir.        */
/*                                                                     */
/*  HuggingFace CORS'a açıktır; bu yüzden istekler doğrudan tarayıcıdan*/
/*  gider — aracı sunucu gerekmez, anahtar gerekmez.                   */
/* ------------------------------------------------------------------ */

const API = "https://huggingface.co/api/models";
const RAW = (repo, dosya) => `https://huggingface.co/${repo}/raw/main/${dosya}`;

/** Her türlü girdiden "org/model" deposunu çıkarır.
 *  Kabul eder: tam URL, /models/ yolu, çıplak org/model, GGUF alt dosya yolu. */
export function repoAyikla(girdi) {
  if (!girdi) return null;
  let s = String(girdi).trim();
  s = s.replace(/^["'<(\[]+|["'>)\]]+$/g, "");
  // Tam URL ise yolu al
  const m = s.match(/huggingface\.co\/(?:models\/)?([^\s?#]+)/i);
  if (m) s = m[1];
  s = s.replace(/^\/+/, "").split(/[?#]/)[0];
  // /tree/main, /blob/main/... gibi ekleri at
  s = s.replace(/\/(tree|blob|resolve|commits?|discussions|raw)\/.*$/i, "");
  s = s.replace(/\/+$/, "");
  const p = s.split("/").filter(Boolean);
  if (p.length < 2) return null;
  // İlk iki bileşen depo adıdır
  const repo = `${p[0]}/${p[1]}`;
  return /^[\w.\-]+\/[\w.\-]+$/.test(repo) ? repo : null;
}

/** Bir metin içindeki TÜM HuggingFace depolarını bulur. */
export function repolariBul(metin) {
  if (!metin) return [];
  const bulunan = new Set();
  const url = /https?:\/\/(?:www\.)?huggingface\.co\/[^\s,;)"'<>]+/gi;
  for (const u of metin.match(url) || []) {
    const r = repoAyikla(u);
    if (r) bulunan.add(r);
  }
  // Çıplak "org/model" — yalnızca bilinen dosya uzantısı değilse
  const ciplak = /(?:^|\s)([A-Za-z0-9][\w.\-]{1,40}\/[A-Za-z0-9][\w.\-]{1,80})(?=\s|$|[.,;)])/g;
  let x;
  while ((x = ciplak.exec(metin))) {
    const c = x[1];
    if (/\.(js|ts|jsx|py|md|json|html|css|txt|png|jpg|sh|yml)$/i.test(c)) continue;
    if (/^(https?|www)/i.test(c)) continue;
    bulunan.add(c);
  }
  return [...bulunan].slice(0, 4);
}

const jget = async (url, sinyal) => {
  const r = await fetch(url, { signal: sinyal });
  if (!r.ok) {
    const e = new Error(`HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return r.json();
};

/* ------------------------------------------------------------------ */
/*  config.json → KV geometrisi                                        */
/* ------------------------------------------------------------------ */

/* Bağlamla büyüyen KV TUTMAYAN katman türleri: durumları sabit boyutludur. */
const LINEER = new Set([
  "linear_attention", "mamba", "recurrent", "gated_deltanet", "conv", "mlp", "moe",
  "agnes_delta_attention",
]);

const benzersiz = (d) => new Set(d).size;

/** Katman türlerini tek biçime indirger: her katman için "tam" | "pencere" | "yok".
 *  Üreticiler aynı bilgiyi farklı alan adlarıyla yazıyor; tanınmayan bir hibrit
 *  sessizce "bütün katmanlar KV tutar" sayılırsa KV birkaç kat şişer. */
function katmanTurleri(t, L) {
  const pencereMi = (i, dizi) => (dizi.includes(i) ? "pencere" : "tam");
  const N = [...Array(L).keys()];

  if (Array.isArray(t.layer_types) && t.layer_types.length)
    return t.layer_types.slice(0, L).map((k) =>
      LINEER.has(k) ? "yok" : k === "sliding_attention" ? "pencere" : "tam");

  // Kimi Linear (1'den sayar)
  const kda = t.linear_attn_config;
  if (kda?.kda_layers?.length) return N.map((i) => (kda.kda_layers.includes(i + 1) ? "yok" : "tam"));

  // Nemotron-H'nin yeni biçimi: mamba / moe / attention blokları
  if (Array.isArray(t.layers_block_type) && t.layers_block_type.length)
    return t.layers_block_type.map((k) => (k === "attention" ? "tam" : "yok"));
  if (typeof t.hybrid_override_pattern === "string" && t.hybrid_override_pattern.includes("*"))
    return [...t.hybrid_override_pattern].map((k) => (k === "*" ? "tam" : "yok"));

  const tamListesi = t.full_attention_layers || t.gqa_layers;
  if (Array.isArray(tamListesi)) return N.map((i) => (tamListesi.includes(i) ? "tam" : "yok"));

  // Ling 3.x: her grubun son katmanı MLA, gerisi KDA
  if (t.model_type === "bailing_hybrid" && t.layer_group_size)
    return N.map((i) => ((i + 1) % t.layer_group_size === 0 ? "tam" : "yok"));

  // Qwen3-Next: layer_types yazılmamış ama linear attention alanları var
  if (t.linear_num_key_heads)
    return N.map((i) => ((i + 1) % (t.full_attention_interval || 4) === 0 ? "tam" : "yok"));

  // MiMo: 1 = kayan pencere, 0 = global
  if (Array.isArray(t.hybrid_layer_pattern))
    return t.hybrid_layer_pattern.slice(0, L).map((k) => (k ? "pencere" : "tam"));
  // Inkling: kayan pencereli katmanların listesi
  if (Array.isArray(t.local_layer_ids)) return N.map((i) => pencereMi(i, t.local_layer_ids));
  // IQuest: baş + tekrar eden blok + son
  if (t.use_hybrid_layers && Array.isArray(t.hybrid_layers_types_block)) {
    const blok = Array(t.num_hybrid_layers_block || 0).fill(t.hybrid_layers_types_block).flat();
    return [...(t.first_layers_types || []), ...blok, ...(t.last_layers_types || [])]
      .map((k) => (k === "sliding_attention" ? "pencere" : "tam"));
  }
  // Ergo: her N katmanda bir global
  if (t.global_attention_every_n_layers && t.local_attention_window)
    return N.map((i) => ((i + 1) % t.global_attention_every_n_layers === 0 ? "tam" : "pencere"));
  return null;
}

/** config.json → { e, L, sw, w, Lt, es?, tip }. Alanların anlamı: src/data/models.js */
export function konfigdenKV(cfg) {
  if (!cfg) return null;
  const t = cfg.text_config || cfg.language_config || cfg.llm_config || cfg;
  const L = t.num_hidden_layers || t.n_layer || t.num_layers ||
    (Array.isArray(t.layers_block_type) ? t.layers_block_type.length : 0);
  if (!L) return null;

  const hs = t.hidden_size || t.d_model || t.n_embd;
  const H = t.num_attention_heads || t.n_head;
  const kvh = t.num_global_key_value_heads || (t.num_key_value_heads ?? t.num_kv_heads ??
    t.num_attention_groups_full_attention ?? t.num_attention_groups ?? H);
  const hd = t.global_head_dim || t.head_dim || t.attention_head_size || (hs && H ? Math.floor(hs / H) : null);
  const vhd = t.swa_v_head_dim ? t.v_head_dim || hd : hd; // MiMo: V, K'den dar

  // MLA (DeepSeek/GLM/Kimi/Ling): tek gizil vektör, K ve V ayrı tutulmaz
  const mla = t.kv_lora_rank ? t.kv_lora_rank + (t.qk_rope_head_dim || 0) : 0;
  const e = mla || (kvh && hd ? kvh * (hd + vhd) : null);
  if (!e) return null;
  /* Kayan pencereli katmanın geometrisi global katmandan farklı olabilir
     (Gemma 4, MiMo Flash, Inkling): farklıysa es alanına yazılır. */
  const yerelH = t.swa_num_key_value_heads || t.num_key_value_heads;
  const yerelK = t.swa_head_dim || t.head_dim, yerelV = t.swa_v_head_dim || yerelK;
  const es = !mla && yerelH && yerelK ? yerelH * (yerelK + yerelV) : e;
  const swa = t.sliding_window || t.sliding_window_size || t.local_attention_window || 0;

  /* DeepSeek V4 / V4.1 ve türevleri: katman başına sıkıştırma oranı.
     0 = yalnızca kayan pencere, r>1 = r token'a bir kayıt, negatif = sıkıştırmasız.
     K ve V tek vektörü paylaşır (resmî inference/model.py: wkv → head_dim), bu
     yüzden eleman sayısı 2×head_dim değil head_dim'dir. V4.1'de katmanların çoğu
     kendi KV'sini tutmaz, kv_source_layer_ids'teki kaynağı okur. */
  if (Array.isArray(t.compress_ratios) && t.compress_ratios.length) {
    const kaynak = t.kv_source_layer_ids;
    let eff = 0, pencere = 0;
    t.compress_ratios.slice(0, L).forEach((r, i) => {
      if (r === 0) pencere++;
      else if (!kaynak || kaynak.includes(i)) eff += r < 0 ? 1 : 1 / r;
    });
    return {
      e: mla || hd, L: Math.round((eff + pencere) * 1000) / 1000,
      sw: pencere, w: pencere ? swa : 0, Lt: L, tip: "hiyerarşik sıkıştırma",
    };
  }

  let tur = katmanTurleri(t, L);
  const Lt = tur ? tur.length : L;
  const hibrit = !!tur && tur.includes("yok");

  // KV paylaşımı: başka katmanın önbelleğini okuyan katman ayrı yer kaplamaz
  if (t.num_kv_shared_layers && tur) tur = tur.slice(0, L - t.num_kv_shared_layers);
  if (Array.isArray(t.kv_source_layers) && benzersiz(t.kv_source_layers) < L) {
    const tum = tur || Array(L).fill("tam");
    tur = tum.filter((_, i) => t.kv_source_layers[i] === i);
  }

  // Döngülü (looped) transformer: ağırlık paylaşılır ama her geçiş kendi KV'sini tutar
  let carpan = 1;
  const d = t.loop_config || cfg.loop_settings;
  if (d) {
    const bas = d.core_start ?? d.start, son = d.core_end ?? d.end, gecis = d.num_passes ?? d.eval_count;
    const tum = tur || Array(L).fill("tam");
    if (gecis > 1 && son > bas)
      tur = [...tum.slice(0, bas), ...Array(gecis).fill(tum.slice(bas, son)).flat(), ...tum.slice(son)];
  } else if (t.num_loops > 1) carpan = t.num_loops;
  // LongCat: num_layers bir "çift blok" sayar, her birinde iki dikkat katmanı var
  if (t.model_type === "pro_v" || /longcat/i.test(t.model_type || "")) carpan = 2;

  if (tur) {
    const sw = tur.filter((k) => k === "pencere").length;
    const attn = tur.filter((k) => k !== "yok").length;
    if (!attn) return null;
    return {
      e, L: attn * carpan, sw: sw * carpan, w: sw ? swa : 0, Lt: Math.max(Lt, tur.length) * carpan,
      ...(sw && es !== e ? { es } : {}),
      tip: hibrit ? "hybrid linear" : sw ? "sliding window" : mla ? "MLA" : "GQA",
    };
  }

  const maxPos = t.max_position_embeddings || t.model_max_length || 0;
  if (swa && t.use_sliding_window !== false && (!maxPos || swa < maxPos))
    return { e, L: L * carpan, sw: L * carpan, w: swa, Lt: L * carpan, tip: "sliding window" };
  return { e, L: L * carpan, sw: 0, w: 0, Lt: L * carpan, tip: mla ? "MLA" : "GQA" };
}

/** Modelin kendi speculative decoding taslağı (MTP / DSpark / DFly head'i). */
export function mtpSayisi(cfg) {
  for (const src of [cfg?.text_config || cfg?.language_config || cfg?.llm_config || {}, cfg || {}]) {
    for (const k of ["num_nextn_predict_layers", "mtp_num_hidden_layers", "num_mtp_modules",
      "mtp_transformer_layers", "mtp_num_layers", "dfly_num_hidden_layers"]) {
      if (typeof src[k] === "number" && src[k] > 0) return src[k];
    }
    if (src.dspark_target_layer_ids?.length) return src.dspark_target_layer_ids.length;
    if (src.use_mtp === true) return 1;
    for (const m of [src.mtp, src.mtp_config])
      if (m && typeof m === "object" && m.num_hidden_layers > 0) return m.num_hidden_layers;
  }
  return 0;
}

const TIP_BAYT = { F64: 8, I64: 8, F32: 4, I32: 4, U32: 4, BF16: 2, F16: 2 };

/** safetensors üstverisinden parametre sayısı.
 *  4-bit ağırlık U8'e ikişer ikişer paketlenir. HF bunu çoğu depoda açıp sayıyor
 *  ama bazılarında baytı parametre sanıyor (MiniMax-M3.1-Flash: 220B yazıyor,
 *  gerçekte 428B). Ayırt eden şey dosya boyutu: sayaç açılmışsa bayt toplamı
 *  dosyadan belirgin büyük çıkar. */
export function parametreSayisi(st) {
  const p = st?.parameters || {};
  const dokum = Object.values(p).reduce((a, b) => a + b, 0);
  const toplam = Math.max(st?.total || 0, dokum); // "total" bazı depolarda hatalı
  if (!p.U8 || !st.totalFileSize) return toplam;
  const bayt = Object.entries(p).reduce((a, [tip, n]) => a + n * (TIP_BAYT[tip] || 1), 0);
  return bayt <= st.totalFileSize ? toplam + p.U8 : toplam;
}

/** MoE modellerde token başına aktif parametreyi config'den kestir. */
export function aktifParametre(cfg, toplamB) {
  const t = cfg?.text_config || cfg?.language_config || cfg?.llm_config || cfg || {};
  // Nemotron-H katman sayısını değil blok listesini yazar; uzman katmanı ayrı bloktur.
  const blok = Array.isArray(t.layers_block_type) ? t.layers_block_type : null;
  const L = t.num_hidden_layers || blok?.length, hs = t.hidden_size;
  if (!L || !hs) return toplamB;
  const topk = t.num_experts_per_tok;
  const mi = t.moe_intermediate_size || t.intermediate_size;
  const uzmanSayisi =
    t.n_routed_experts || t.num_experts || t.num_local_experts || 0;
  if (!topk || !mi || !uzmanSayisi || uzmanSayisi <= topk) return toplamB;

  const paylasimli = t.n_shared_experts || 0;
  const H = t.num_attention_heads || 1;
  const kvh = t.num_key_value_heads || H;
  const hd = t.head_dim || Math.floor(hs / H);
  const attn = hs * H * hd + 2 * hs * kvh * hd + H * hd * hs;
  // Latent MoE'de uzmanlar hidden_size yerine daha dar bir uzayda çalışır.
  const mlp = 3 * mi * ((t.moe_latent_size || hs) * topk + hs * paylasimli);
  const moeL = blok ? blok.filter((b) => b === "moe").length : L;
  const attnL = blok ? L - moeL : L;
  const emb = (t.vocab_size || 0) * hs * 2;
  const tahmin = (attnL * attn + moeL * mlp + emb) / 1e9;
  return Math.max(0.1, Math.min(tahmin, toplamB));
}

/* ------------------------------------------------------------------ */
/*  ANA GİRİŞ: bir depoyu analiz et                                    */
/* ------------------------------------------------------------------ */

export async function modeliAnalizEt(girdiRepo, sinyal) {
  const repo = repoAyikla(girdiRepo);
  if (!repo) throw new Error("Bu bir HuggingFace model yolu gibi görünmüyor. Örnek: Qwen/Qwen3.8-27B");

  let bilgi;
  try {
    bilgi = await jget(
      `${API}/${repo}?expand[]=safetensors&expand[]=gated&expand[]=downloads&expand[]=likes&expand[]=cardData&expand[]=tags&expand[]=pipeline_tag&expand[]=siblings&expand[]=lastModified`,
      sinyal
    );
  } catch (e) {
    if (e.status === 401 || e.status === 403 || e.status === 404)
      throw new Error(
        `"${repo}" okunamadı. HuggingFace bu depo için erişim vermiyor; üç olasılık var: ` +
          `(a) yazım hatası — büyük/küçük harf önemlidir, (b) depo kapalı (gated) ve önce lisans onayı gerekiyor, ` +
          `(c) depo özel. Adresi tarayıcıda açıp doğrula: https://huggingface.co/${repo}`
      );
    throw new Error(`HuggingFace'e ulaşılamadı (${e.message}).`);
  }

  let cfg = null;
  let tabanRepo = null; // config'in alındığı taban model (türev depolarda)
  try {
    cfg = await jget(RAW(repo, "config.json"), sinyal);
  } catch {
    /* GGUF/MLX depolarında config.json yoktur. Model kartındaki base_model
       alanını izleyerek taban modelin mimarisini almaya çalış. */
    const bm = bilgi.cardData?.base_model;
    const aday = repoAyikla(Array.isArray(bm) ? bm[0] : bm);
    if (aday && aday !== repo) {
      try {
        cfg = await jget(RAW(aday, "config.json"), sinyal);
        tabanRepo = aday;
        // Parametre sayımı da taban depodan gelsin — kuantize depolarda
        // safetensors üstverisi yoktur ve config'ten tahmin MoE'de çok saparr.
        try {
          const tb = await jget(`${API}/${aday}?expand[]=safetensors`, sinyal);
          if (tb?.safetensors?.total) bilgi.safetensors = tb.safetensors;
        } catch {
          /* önemli değil, aşağıda tahmine düşer */
        }
      } catch {
        /* taban model de okunamadı — aşağıda uyarı verilir */
      }
    }
  }

  const st = bilgi.safetensors || {};
  const tags = bilgi.tags || [];
  const dosyalar = (bilgi.siblings || []).map((s) => s.rfilename || "");
  const ggufDosyalari = dosyalar.filter((f) => /\.gguf$/i.test(f));
  const kuantizeMi =
    /gguf|awq|gptq|mlx|exl\d|bnb|int4|fp4|nf4/i.test(repo) ||
    tags.some((t) => /gguf|awq|gptq|mlx|exl|4bit|8bit/i.test(t));

  const kv = konfigdenKV(cfg);
  let tp = parametreSayisi(st) / 1e9 || null;

  // safetensors sayımı yoksa GGUF dosya boyutundan geri hesapla
  let tahminiTp = false;
  if (!tp && cfg) {
    const t = cfg.text_config || cfg;
    // Kaba parametre tahmini: katman × (attention + MLP) + embedding
    const L = t.num_hidden_layers, hs = t.hidden_size, V = t.vocab_size || 0;
    const inter = t.intermediate_size || (hs ? 4 * hs : 0);
    const uzman = t.n_routed_experts || t.num_experts || t.num_local_experts || 0;
    const mi = t.moe_intermediate_size || 0;
    if (L && hs) {
      // MoE'de MLP yerine TÜM uzmanların toplamı bellekte durur
      const mlp = uzman && mi ? 3 * hs * mi * uzman : 3 * hs * inter;
      tp = (L * (4 * hs * hs + mlp) + 2 * V * hs) / 1e9;
      tahminiTp = true;
    }
  }

  const ap = cfg && tp ? aktifParametre(cfg, tp) : tp;
  const t = cfg?.text_config || cfg?.language_config || cfg?.llm_config || cfg || {};
  const ctxTok = t.max_position_embeddings || t.model_max_length || 0;

  const uyarilar = [];
  if (bilgi.gated) uyarilar.push("Bu depo kapalı (gated): indirmeden önce HuggingFace üzerinden erişim onayı almalısın.");
  if (!cfg)
    uyarilar.push(
      "config.json okunamadı — bu depo büyük ihtimalle yalnızca kuantize dosya (GGUF/MLX) barındırıyor ve model kartında bir taban model (base_model) belirtmemiş. Taban modelin kendi deposunu ver, tam hesabı oradan çıkarayım."
    );
  else if (tabanRepo)
    uyarilar.push(
      `Bu depoda config.json yok; mimari ve KV geometrisi taban modelden (${tabanRepo}) alındı. Parametre sayısı doğru, ama indireceğin dosyanın gerçek boyutunu depo dosya listesinden teyit et.`
    );
  if (kuantizeMi) uyarilar.push("Bu depo zaten kuantize edilmiş ağırlık içeriyor. Aşağıdaki bellek hesabı seçtiğin kuantizasyona göre yapılır; kendi indireceğin dosyanın boyutunu HuggingFace'teki dosya listesinden doğrula.");
  if (tahminiTp) uyarilar.push("Parametre sayısı safetensors üstverisinde yoktu; config.json'dan tahmin edildi (±%15 sapabilir).");
  if (!kv) uyarilar.push("KV cache geometrisi çıkarılamadı — bellek hesabı yalnızca ağırlıkları kapsar.");

  const pipeline = bilgi.pipeline_tag || "";
  const metinUretimiMi =
    !pipeline || /text-generation|text2text|image-text-to-text|any-to-any|conversational/i.test(pipeline);
  if (!metinUretimiMi)
    uyarilar.push(`Bu depo "${pipeline}" olarak etiketlenmiş — bir sohbet/metin üretimi modeli olmayabilir (ör. görüntü, ses veya video modeli). Simülasyon sonuçları anlamsız olabilir.`);

  const lisans =
    bilgi.cardData?.license_name ||
    (Array.isArray(bilgi.cardData?.license) ? bilgi.cardData.license[0] : bilgi.cardData?.license) ||
    "belirtilmemiş";

  return {
    repo,
    tabanRepo,
    url: `https://huggingface.co/${repo}`,
    ad: repo.split("/")[1],
    tp: tp ? Math.round(tp * 10) / 10 : null,
    ap: ap ? Math.round(ap * 10) / 10 : null,
    kv,
    ctxK: ctxTok ? Math.round(ctxTok / 1024) : null,
    ctxTok,
    lisans,
    mimari: (cfg?.architectures || t.architectures || [])[0] || "?",
    modelTipi: cfg?.model_type || t.model_type || "",
    indirme: bilgi.downloads || 0,
    begeni: bilgi.likes || 0,
    guncelleme: bilgi.lastModified ? String(bilgi.lastModified).slice(0, 10) : "",
    gated: !!bilgi.gated,
    vl: !!(cfg?.vision_config || cfg?.audio_config) || /image-text|any-to-any/i.test(pipeline),
    pipeline,
    kuantizeMi,
    ggufSayisi: ggufDosyalari.length,
    uzmanSayisi: t.n_routed_experts || t.num_experts || t.num_local_experts || 0,
    aktifUzman: t.num_experts_per_tok || 0,
    katman: t.num_hidden_layers || 0,
    tags: tags.filter((x) => !x.includes(":")).slice(0, 12),
    uyarilar,
    /* Simülasyona takılabilir model kaydı */
    kayit:
      tp && kv
        ? {
            id: `hf_${repo.replace(/[^\w]/g, "_")}`.slice(0, 60),
            ad: repo,
            aile: "HuggingFace'ten",
            tp: Math.round(tp * 10) / 10,
            ap: Math.round((ap || tp) * 10) / 10,
            ctx: ctxTok ? Math.max(1, Math.round(ctxTok / 1024)) : 32,
            lis: lisans,
            hf: repo,
            kv: { e: kv.e, L: kv.L, sw: kv.sw, w: kv.w, Lt: kv.Lt, ...(kv.es ? { es: kv.es } : {}) },
            harici: true,
            vl: !!(cfg?.vision_config),
          }
        : null,
  };
}
