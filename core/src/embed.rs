//! Turning text into a vector, in this process: a small BERT-family sentence model (all-MiniLM-L6-v2 by default) run
//! on the processor. This is what memory is searched with. It used to be a 0.6-billion-parameter model held in
//! memory by a separate model server (about 1 GB); this one is 23 million parameters, and its weights are read
//! straight from the file on disk (memory-mapped), so they cost no memory the system can't take back in an instant.
//!
//! Three parts, all here so nothing else has to be installed:
//!   - the tokenizer BERT models use (lower-case, accents off, split on spaces and punctuation, then WordPiece);
//!   - the model's forward pass (embeddings, then for each layer attention and a feed-forward step, with the matrix
//!     products done by the `matrixmultiply` crate, which has NEON kernels for Apple silicon);
//!   - pooling (the average over the tokens, or the first token) and scaling to unit length.
//!
//! The model folder holds `model.safetensors`, `config.json`, `tokenizer.json` (as published) and `kai-embed.json`,
//! which says what the model is called here and how it wants to be used.

use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use unicode_categories::UnicodeCategories;
use unicode_normalization::UnicodeNormalization;

/// What the text is: something he said (some models want a prefix on those), or a note.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Ask,
    Note,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Manifest {
    /// What this model is called in Kai's records. Notes remember which model made their vectors by this.
    pub id: String,
    /// "mean": the average over all tokens. "cls": the first token.
    pub pooling: String,
    pub ask_prefix: String,
    pub note_prefix: String,
    /// The most tokens read from one text, the two markers included. Anything past it is left out.
    pub max_tokens: usize,
}

impl Default for Manifest {
    fn default() -> Self {
        Manifest { id: "embed".into(), pooling: "mean".into(), ask_prefix: String::new(), note_prefix: String::new(), max_tokens: 256 }
    }
}

// ---------------------------------------------------------------- the tokenizer

#[derive(Deserialize)]
struct TokNormalizer {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default = "yes")]
    clean_text: bool,
    #[serde(default = "yes")]
    handle_chinese_chars: bool,
    #[serde(default)]
    strip_accents: Option<bool>,
    #[serde(default = "yes")]
    lowercase: bool,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
struct TokKind {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct TokModel {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    unk_token: Option<String>,
    #[serde(default)]
    continuing_subword_prefix: Option<String>,
    #[serde(default)]
    max_input_chars_per_word: Option<usize>,
    vocab: HashMap<String, u32>,
}

#[derive(Deserialize)]
struct TokAdded {
    id: u32,
    content: String,
    #[serde(default)]
    special: bool,
}

#[derive(Deserialize)]
struct TokFile {
    normalizer: TokNormalizer,
    pre_tokenizer: TokKind,
    model: TokModel,
    #[serde(default)]
    added_tokens: Vec<TokAdded>,
}

/// BERT's tokenizer, as the `tokenizers` library does it for a `tokenizer.json` of this shape.
pub struct WordPiece {
    vocab: HashMap<String, u32>,
    clean_text: bool,
    chinese: bool,
    strip_accents: bool,
    lowercase: bool,
    prefix: String,
    max_chars: usize,
    unk: u32,
    cls: u32,
    sep: u32,
    /// Markers like [SEP] written out in the text itself are kept whole, as the library does. Longest first.
    special: Vec<(String, u32)>,
}

fn is_chinese_char(c: char) -> bool {
    matches!(c as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x20000..=0x2A6DF | 0x2A700..=0x2B73F | 0x2B740..=0x2B81F | 0x2B920..=0x2CEAF | 0xF900..=0xFAFF | 0x2F800..=0x2FA1F)
}

fn is_bert_whitespace(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\r') || c.is_whitespace()
}

fn is_bert_control(c: char) -> bool {
    !matches!(c, '\t' | '\n' | '\r') && c.is_other()
}

fn is_bert_punctuation(c: char) -> bool {
    c.is_ascii_punctuation() || c.is_punctuation()
}

impl WordPiece {
    pub fn from_json(text: &str) -> Result<Self, String> {
        let f: TokFile = serde_json::from_str(text).map_err(|e| format!("tokenizer.json doesn't read as a BERT tokenizer ({e})"))?;
        if f.normalizer.kind != "BertNormalizer" || f.pre_tokenizer.kind != "BertPreTokenizer" || f.model.kind != "WordPiece" {
            return Err(format!("a {} / {} / {} tokenizer isn't one this can run (it does BERT's)", f.normalizer.kind, f.pre_tokenizer.kind, f.model.kind));
        }
        let unk_token = f.model.unk_token.unwrap_or_else(|| "[UNK]".into());
        let id = |t: &str| f.model.vocab.get(t).copied().ok_or_else(|| format!("the vocabulary has no {t}"));
        let (unk, cls, sep) = (id(&unk_token)?, id("[CLS]")?, id("[SEP]")?);
        let mut special: Vec<(String, u32)> = f.added_tokens.into_iter().filter(|a| a.special && !a.content.is_empty()).map(|a| (a.content, a.id)).collect();
        special.sort_by_key(|s| std::cmp::Reverse(s.0.len()));
        Ok(WordPiece {
            clean_text: f.normalizer.clean_text,
            chinese: f.normalizer.handle_chinese_chars,
            // Left unsaid, accents go when the text is lower-cased (the library's rule).
            strip_accents: f.normalizer.strip_accents.unwrap_or(f.normalizer.lowercase),
            lowercase: f.normalizer.lowercase,
            prefix: f.model.continuing_subword_prefix.unwrap_or_else(|| "##".into()),
            max_chars: f.model.max_input_chars_per_word.unwrap_or(100),
            vocab: f.model.vocab,
            unk,
            cls,
            sep,
            special,
        })
    }

    pub fn vocab_top(&self) -> u32 {
        self.vocab.values().copied().max().unwrap_or(0)
    }

    fn normalize(&self, text: &str) -> String {
        let mut s: String = if self.clean_text {
            text.chars().filter(|&c| !(c == '\0' || c == '\u{fffd}' || is_bert_control(c))).map(|c| if is_bert_whitespace(c) { ' ' } else { c }).collect()
        } else {
            text.to_string()
        };
        if self.chinese {
            let mut out = String::with_capacity(s.len());
            for c in s.chars() {
                if is_chinese_char(c) {
                    out.push(' ');
                    out.push(c);
                    out.push(' ');
                } else {
                    out.push(c);
                }
            }
            s = out;
        }
        if self.strip_accents {
            s = s.nfd().filter(|c| !c.is_mark_nonspacing()).collect();
        }
        if self.lowercase {
            // Character by character, as the library does (so a final sigma gets no special treatment).
            s = s.chars().flat_map(|c| c.to_lowercase()).collect();
        }
        s
    }

    fn word(&self, word: &str, out: &mut Vec<u32>) {
        if word.chars().count() > self.max_chars {
            out.push(self.unk);
            return;
        }
        let from = out.len();
        let mut start = 0;
        let mut piece = String::new();
        while start < word.len() {
            let mut end = word.len();
            let mut found = None;
            while start < end {
                piece.clear();
                if start > 0 {
                    piece.push_str(&self.prefix);
                }
                piece.push_str(&word[start..end]);
                if let Some(&id) = self.vocab.get(piece.as_str()) {
                    found = Some(id);
                    break;
                }
                // One character shorter.
                end -= word[start..end].chars().next_back().map_or(1, char::len_utf8);
            }
            match found {
                Some(id) => {
                    out.push(id);
                    start = end;
                }
                None => {
                    // No piece fits: the whole word is unknown.
                    out.truncate(from);
                    out.push(self.unk);
                    return;
                }
            }
        }
    }

    fn plain(&self, text: &str, out: &mut Vec<u32>) {
        let norm = self.normalize(text);
        for chunk in norm.split(char::is_whitespace) {
            let mut start = 0;
            for (i, c) in chunk.char_indices() {
                if is_bert_punctuation(c) {
                    if i > start {
                        self.word(&chunk[start..i], out);
                    }
                    let end = i + c.len_utf8();
                    self.word(&chunk[i..end], out);
                    start = end;
                }
            }
            if start < chunk.len() {
                self.word(&chunk[start..], out);
            }
        }
    }

    /// The token numbers for a text, markers at both ends, at most `max` in all.
    pub fn encode(&self, text: &str, max: usize) -> Vec<u32> {
        let mut ids = Vec::with_capacity(32);
        // Markers written out in the text are found first, in the text as it came.
        let (mut seg, mut i) = (0, 0);
        while i < text.len() {
            if let Some((tok, id)) = self.special.iter().find(|(t, _)| text[i..].starts_with(t.as_str())) {
                if i > seg {
                    self.plain(&text[seg..i], &mut ids);
                }
                ids.push(*id);
                i += tok.len();
                seg = i;
            } else {
                i += text[i..].chars().next().map_or(1, char::len_utf8);
            }
        }
        if seg < text.len() {
            self.plain(&text[seg..], &mut ids);
        }
        ids.truncate(max.saturating_sub(2));
        let mut out = Vec::with_capacity(ids.len() + 2);
        out.push(self.cls);
        out.extend(ids);
        out.push(self.sep);
        out
    }
}

// ---------------------------------------------------------------- the weights, read in place from the file

struct Mapped {
    ptr: *mut libc::c_void,
    len: usize,
}

impl Mapped {
    fn open(path: &Path) -> Result<Self, String> {
        use std::os::unix::io::AsRawFd;
        let file = std::fs::File::open(path).map_err(|e| format!("can't open {} ({e})", path.display()))?;
        let len = file.metadata().map_err(|e| e.to_string())?.len() as usize;
        if len < 16 {
            return Err(format!("{} is too small to be a model", path.display()));
        }
        // SAFETY: a read-only private mapping of a file we just opened; the length is the file's own.
        let ptr = unsafe { libc::mmap(std::ptr::null_mut(), len, libc::PROT_READ, libc::MAP_PRIVATE, file.as_raw_fd(), 0) };
        if ptr == libc::MAP_FAILED {
            return Err(format!("can't map {} ({})", path.display(), std::io::Error::last_os_error()));
        }
        Ok(Mapped { ptr, len })
    }

    fn bytes(&self) -> &[u8] {
        // SAFETY: the mapping is `len` bytes, readable, and lives as long as `self`.
        unsafe { std::slice::from_raw_parts(self.ptr as *const u8, self.len) }
    }
}

impl Drop for Mapped {
    fn drop(&mut self) {
        // SAFETY: unmapping exactly what was mapped.
        unsafe { libc::munmap(self.ptr, self.len) };
    }
}

/// A run of numbers somewhere in the mapped file (or in `Weights::owned`, for the odd tensor that isn't aligned).
#[derive(Clone, Copy)]
struct W {
    ptr: *const f32,
    len: usize,
}

impl W {
    fn get(&self) -> &[f32] {
        // SAFETY: made by `Weights::take`, which checked the range lies inside the mapping (or an owned buffer), is
        // aligned for f32, and both outlive every `W` (they're fields of the same `Embedder`, never handed out).
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
}

#[derive(Deserialize)]
struct TensorInfo {
    dtype: String,
    shape: Vec<usize>,
    data_offsets: [usize; 2],
}

struct Weights {
    map: Mapped,
    data_from: usize,
    tensors: HashMap<String, TensorInfo>,
    /// Some checkpoints put "bert." in front of every name.
    prefix: String,
    owned: Vec<Box<[f32]>>,
}

impl Weights {
    fn open(path: &Path) -> Result<Self, String> {
        let map = Mapped::open(path)?;
        let bytes = map.bytes();
        let head = u64::from_le_bytes(bytes[..8].try_into().unwrap()) as usize;
        if head > 100 << 20 || 8 + head > bytes.len() {
            return Err("the model file's header doesn't make sense (is it a .safetensors file?)".into());
        }
        let raw: HashMap<String, serde_json::Value> = serde_json::from_slice(&bytes[8..8 + head]).map_err(|e| format!("the model file's header doesn't read ({e})"))?;
        let mut tensors = HashMap::new();
        for (name, v) in raw {
            if name == "__metadata__" {
                continue;
            }
            let info: TensorInfo = serde_json::from_value(v).map_err(|e| format!("tensor {name}: {e}"))?;
            tensors.insert(name, info);
        }
        let prefix = if tensors.contains_key("embeddings.word_embeddings.weight") {
            String::new()
        } else if tensors.contains_key("bert.embeddings.word_embeddings.weight") {
            "bert.".to_string()
        } else {
            return Err("this isn't a BERT model (no embeddings.word_embeddings.weight in the file)".into());
        };
        Ok(Weights { data_from: 8 + head, map, tensors, prefix, owned: Vec::new() })
    }

    /// The tensor called `name`, which must have exactly this shape.
    fn take(&mut self, name: &str, shape: &[usize]) -> Result<W, String> {
        let full = format!("{}{}", self.prefix, name);
        let t = self.tensors.get(&full).ok_or_else(|| format!("the model has no {full}"))?;
        if t.dtype != "F32" {
            return Err(format!("{full} is {}, and this reads 32-bit floats", t.dtype));
        }
        if t.shape != shape {
            return Err(format!("{full} is {:?}, expected {:?}", t.shape, shape));
        }
        let len: usize = shape.iter().product();
        let (from, to) = (self.data_from + t.data_offsets[0], self.data_from + t.data_offsets[1]);
        if to < from || to - from != len * 4 || to > self.map.len {
            return Err(format!("{full} runs past the end of the file"));
        }
        let ptr = self.map.bytes()[from..].as_ptr();
        if cfg!(target_endian = "little") && (ptr as usize) % std::mem::align_of::<f32>() == 0 {
            return Ok(W { ptr: ptr as *const f32, len });
        }
        // Not where a float can be read in place: copy it out once.
        let copy: Box<[f32]> = self.map.bytes()[from..to].chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
        let w = W { ptr: copy.as_ptr(), len };
        self.owned.push(copy);
        Ok(w)
    }
}

// ---------------------------------------------------------------- the model

#[derive(Deserialize)]
struct BertConfig {
    hidden_size: usize,
    num_hidden_layers: usize,
    num_attention_heads: usize,
    intermediate_size: usize,
    max_position_embeddings: usize,
    vocab_size: usize,
    #[serde(default = "two")]
    type_vocab_size: usize,
    #[serde(default = "eps")]
    layer_norm_eps: f64,
    #[serde(default = "gelu")]
    hidden_act: String,
    #[serde(default = "absolute")]
    position_embedding_type: String,
}

fn two() -> usize {
    2
}
fn eps() -> f64 {
    1e-12
}
fn gelu() -> String {
    "gelu".into()
}
fn absolute() -> String {
    "absolute".into()
}

struct Norm {
    weight: W,
    bias: W,
}

struct Dense {
    weight: W,
    bias: W,
}

struct Layer {
    query: Dense,
    key: Dense,
    value: Dense,
    attn_out: Dense,
    attn_norm: Norm,
    inter: Dense,
    out: Dense,
    out_norm: Norm,
}

pub struct Embedder {
    pub manifest: Manifest,
    tok: WordPiece,
    hidden: usize,
    heads: usize,
    inter: usize,
    max_pos: usize,
    eps: f32,
    relu: bool,
    cls_pool: bool,
    word: W,
    pos: W,
    typ: W,
    emb_norm: Norm,
    layers: Vec<Layer>,
    // Last, so they go after everything that points into them.
    _weights: Weights,
}

// SAFETY: the raw pointers inside point into the read-only mapping (or owned buffers) that the Embedder itself owns;
// nothing is ever written through them.
unsafe impl Send for Embedder {}

/// y = x · Wᵀ + b, for `rows` rows of `x`. `w` is laid out [outs][ins], as PyTorch stores a linear layer.
fn linear(x: &[f32], rows: usize, ins: usize, d: &Dense, outs: usize, y: &mut [f32]) {
    let (w, b) = (d.weight.get(), d.bias.get());
    debug_assert!(x.len() >= rows * ins && y.len() >= rows * outs && w.len() == outs * ins && b.len() == outs);
    // SAFETY: the three buffers hold rows×ins, ins×outs (read by column: element (i, o) is w[o·ins + i]) and
    // rows×outs numbers, which is what these strides walk.
    unsafe {
        matrixmultiply::sgemm(rows, ins, outs, 1.0, x.as_ptr(), ins as isize, 1, w.as_ptr(), 1, ins as isize, 0.0, y.as_mut_ptr(), outs as isize, 1);
    }
    for row in y[..rows * outs].chunks_exact_mut(outs) {
        for (v, bias) in row.iter_mut().zip(b) {
            *v += bias;
        }
    }
}

fn layer_norm(x: &mut [f32], width: usize, n: &Norm, eps: f32) {
    let (g, b) = (n.weight.get(), n.bias.get());
    for row in x.chunks_exact_mut(width) {
        let mean = row.iter().sum::<f32>() / width as f32;
        let var = row.iter().map(|v| (v - mean) * (v - mean)).sum::<f32>() / width as f32;
        let inv = 1.0 / (var + eps).sqrt();
        for ((v, g), b) in row.iter_mut().zip(g).zip(b) {
            *v = (*v - mean) * inv * g + b;
        }
    }
}

impl Embedder {
    /// Open the model in this folder. Cheap: the weights are mapped, not read.
    pub fn load(dir: &Path) -> Result<Self, String> {
        let read = |name: &str| std::fs::read_to_string(dir.join(name)).map_err(|e| format!("can't read {} ({e})", dir.join(name).display()));
        let manifest: Manifest = match std::fs::read_to_string(dir.join("kai-embed.json")) {
            Ok(t) => serde_json::from_str(&t).map_err(|e| format!("kai-embed.json doesn't read ({e})"))?,
            Err(_) => Manifest::default(),
        };
        let cfg: BertConfig = serde_json::from_str(&read("config.json")?).map_err(|e| format!("config.json doesn't read as a BERT model's ({e})"))?;
        if cfg.position_embedding_type != "absolute" {
            return Err(format!("a model with {} positions isn't one this can run", cfg.position_embedding_type));
        }
        let relu = match cfg.hidden_act.as_str() {
            "gelu" => false,
            "relu" => true,
            other => return Err(format!("a model with {other} activations isn't one this can run")),
        };
        let cls_pool = match manifest.pooling.as_str() {
            "mean" => false,
            "cls" => true,
            other => return Err(format!("kai-embed.json asks for {other} pooling; it's mean or cls")),
        };
        let (h, heads, inter) = (cfg.hidden_size, cfg.num_attention_heads, cfg.intermediate_size);
        if h == 0 || heads == 0 || h % heads != 0 || cfg.num_hidden_layers == 0 || cfg.max_position_embeddings < 8 {
            return Err("config.json describes a model that can't exist".into());
        }
        let tok = WordPiece::from_json(&read("tokenizer.json")?)?;
        if tok.vocab_top() as usize >= cfg.vocab_size {
            return Err("the tokenizer knows more words than the model has rows for".into());
        }

        let mut w = Weights::open(&dir.join("model.safetensors"))?;
        let word = w.take("embeddings.word_embeddings.weight", &[cfg.vocab_size, h])?;
        let pos = w.take("embeddings.position_embeddings.weight", &[cfg.max_position_embeddings, h])?;
        let typ = w.take("embeddings.token_type_embeddings.weight", &[cfg.type_vocab_size, h])?;
        let norm = |w: &mut Weights, name: &str| -> Result<Norm, String> { Ok(Norm { weight: w.take(&format!("{name}.weight"), &[h])?, bias: w.take(&format!("{name}.bias"), &[h])? }) };
        let dense = |w: &mut Weights, name: &str, outs: usize, ins: usize| -> Result<Dense, String> {
            Ok(Dense { weight: w.take(&format!("{name}.weight"), &[outs, ins])?, bias: w.take(&format!("{name}.bias"), &[outs])? })
        };
        let emb_norm = norm(&mut w, "embeddings.LayerNorm")?;
        let mut layers = Vec::with_capacity(cfg.num_hidden_layers);
        for i in 0..cfg.num_hidden_layers {
            let p = format!("encoder.layer.{i}");
            layers.push(Layer {
                query: dense(&mut w, &format!("{p}.attention.self.query"), h, h)?,
                key: dense(&mut w, &format!("{p}.attention.self.key"), h, h)?,
                value: dense(&mut w, &format!("{p}.attention.self.value"), h, h)?,
                attn_out: dense(&mut w, &format!("{p}.attention.output.dense"), h, h)?,
                attn_norm: norm(&mut w, &format!("{p}.attention.output.LayerNorm"))?,
                inter: dense(&mut w, &format!("{p}.intermediate.dense"), inter, h)?,
                out: dense(&mut w, &format!("{p}.output.dense"), h, inter)?,
                out_norm: norm(&mut w, &format!("{p}.output.LayerNorm"))?,
            });
        }
        let max_tokens = manifest.max_tokens.clamp(8, cfg.max_position_embeddings);
        Ok(Embedder {
            manifest: Manifest { max_tokens, ..manifest },
            tok,
            hidden: h,
            heads,
            inter,
            max_pos: cfg.max_position_embeddings,
            eps: cfg.layer_norm_eps as f32,
            relu,
            cls_pool,
            word,
            pos,
            typ,
            emb_norm,
            layers,
            _weights: w,
        })
    }

    pub fn dims(&self) -> usize {
        self.hidden
    }

    /// The token numbers this text becomes (what the model actually reads).
    pub fn tokens(&self, text: &str, kind: Kind) -> Vec<u32> {
        let prefix = if kind == Kind::Ask { &self.manifest.ask_prefix } else { &self.manifest.note_prefix };
        if prefix.is_empty() {
            self.tok.encode(text, self.manifest.max_tokens)
        } else {
            self.tok.encode(&format!("{prefix}{text}"), self.manifest.max_tokens)
        }
    }

    /// The model's last layer for these tokens: `ids.len()` rows of `hidden` numbers.
    fn forward(&self, ids: &[u32]) -> Vec<f32> {
        let (l, h, heads) = (ids.len().min(self.max_pos), self.hidden, self.heads);
        let d = h / heads;
        let (word, pos, typ) = (self.word.get(), self.pos.get(), self.typ.get());
        let mut x = vec![0f32; l * h];
        for (t, &id) in ids.iter().take(l).enumerate() {
            let (we, pe) = (&word[id as usize * h..][..h], &pos[t * h..][..h]);
            for i in 0..h {
                x[t * h + i] = we[i] + pe[i] + typ[i];
            }
        }
        layer_norm(&mut x, h, &self.emb_norm, self.eps);

        let mut q = vec![0f32; l * h];
        let mut k = vec![0f32; l * h];
        let mut v = vec![0f32; l * h];
        let mut ctx = vec![0f32; l * h];
        let mut tmp = vec![0f32; l * h];
        let mut scores = vec![0f32; l * l];
        let mut mid = vec![0f32; l * self.inter];
        let scale = 1.0 / (d as f32).sqrt();
        for layer in &self.layers {
            linear(&x, l, h, &layer.query, h, &mut q);
            linear(&x, l, h, &layer.key, h, &mut k);
            linear(&x, l, h, &layer.value, h, &mut v);
            for head in 0..heads {
                let at = head * d;
                // SAFETY: each head reads its own d columns of q, k and v (l rows, a row every h numbers) and writes
                // its own d columns of ctx; scores is l×l.
                unsafe {
                    // scores = Q_head · K_headᵀ
                    matrixmultiply::sgemm(l, d, l, scale, q.as_ptr().add(at), h as isize, 1, k.as_ptr().add(at), 1, h as isize, 0.0, scores.as_mut_ptr(), l as isize, 1);
                }
                for row in scores.chunks_exact_mut(l) {
                    let top = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                    let mut sum = 0.0;
                    for s in row.iter_mut() {
                        *s = (*s - top).exp();
                        sum += *s;
                    }
                    let inv = 1.0 / sum;
                    for s in row.iter_mut() {
                        *s *= inv;
                    }
                }
                unsafe {
                    // ctx_head = scores · V_head
                    matrixmultiply::sgemm(l, l, d, 1.0, scores.as_ptr(), l as isize, 1, v.as_ptr().add(at), h as isize, 1, 0.0, ctx.as_mut_ptr().add(at), h as isize, 1);
                }
            }
            linear(&ctx, l, h, &layer.attn_out, h, &mut tmp);
            for (t, x) in tmp.iter_mut().zip(&x) {
                *t += x;
            }
            layer_norm(&mut tmp, h, &layer.attn_norm, self.eps);
            std::mem::swap(&mut x, &mut tmp);

            linear(&x, l, h, &layer.inter, self.inter, &mut mid);
            if self.relu {
                for m in mid.iter_mut() {
                    *m = m.max(0.0);
                }
            } else {
                for m in mid.iter_mut() {
                    // GELU, the exact one: x/2 · (1 + erf(x/√2)).
                    *m = 0.5 * *m * (1.0 + libm::erff(*m * std::f32::consts::FRAC_1_SQRT_2));
                }
            }
            linear(&mid, l, self.inter, &layer.out, h, &mut tmp);
            for (t, x) in tmp.iter_mut().zip(&x) {
                *t += x;
            }
            layer_norm(&mut tmp, h, &layer.out_norm, self.eps);
            std::mem::swap(&mut x, &mut tmp);
        }
        x
    }

    /// The vector for a text, at unit length.
    pub fn embed(&self, text: &str, kind: Kind) -> Vec<f32> {
        let ids = self.tokens(text, kind);
        let last = self.forward(&ids);
        let h = self.hidden;
        let rows = last.len() / h;
        let mut out = vec![0f32; h];
        if self.cls_pool {
            out.copy_from_slice(&last[..h]);
        } else {
            for row in last.chunks_exact(h) {
                for (o, v) in out.iter_mut().zip(row) {
                    *o += v;
                }
            }
            for o in out.iter_mut() {
                *o /= rows as f32;
            }
        }
        let norm = out.iter().map(|v| v * v).sum::<f32>().sqrt().max(1e-12);
        for o in out.iter_mut() {
            *o /= norm;
        }
        out
    }
}

/// Where the model is kept: `KAI_EMBED_DIR`, or `models/embed` under Kai's folder.
pub fn model_dir() -> std::path::PathBuf {
    if let Some(d) = std::env::var_os("KAI_EMBED_DIR").filter(|d| !d.is_empty()) {
        return d.into();
    }
    let home = std::env::var_os("JARVIS_HOME")
        .filter(|d| !d.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".jarvis"));
    home.join("models").join("embed")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("tiny-bert")
    }

    #[derive(Deserialize)]
    struct Case {
        text: String,
        ids: Vec<u32>,
    }

    #[derive(Deserialize)]
    struct Expected {
        text: String,
        kind: String,
        vector: Vec<f32>,
    }

    /// The token numbers the `tokenizers` library gives for these texts with this vocabulary (tests/fixtures/README.md).
    #[test]
    fn the_tokenizer_agrees_with_the_reference_on_awkward_text() {
        let tok = WordPiece::from_json(&std::fs::read_to_string(fixture().join("tokenizer.json")).unwrap()).unwrap();
        let cases: Vec<Case> = serde_json::from_str(&std::fs::read_to_string(fixture().join("tokens.json")).unwrap()).unwrap();
        assert!(cases.len() >= 30);
        for c in cases {
            assert_eq!(tok.encode(&c.text, 512), c.ids, "{:?}", c.text);
        }
    }

    /// A tiny made-up model whose answers were worked out by a separate implementation (tests/fixtures/README.md).
    #[test]
    fn the_forward_pass_agrees_with_the_reference() {
        let e = Embedder::load(&fixture()).unwrap();
        let cases: Vec<Expected> = serde_json::from_str(&std::fs::read_to_string(fixture().join("vectors.json")).unwrap()).unwrap();
        assert!(cases.len() >= 6);
        for c in cases {
            let got = e.embed(&c.text, if c.kind == "ask" { Kind::Ask } else { Kind::Note });
            assert_eq!(got.len(), c.vector.len());
            let worst = got.iter().zip(&c.vector).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
            assert!(worst < 2e-5, "{:?}: off by {worst}", c.text);
            let len = got.iter().map(|v| v * v).sum::<f32>().sqrt();
            assert!((len - 1.0).abs() < 1e-5);
        }
    }

    #[test]
    fn long_text_is_cut_at_the_limit_and_empty_text_still_gives_a_vector() {
        let e = Embedder::load(&fixture()).unwrap();
        let long = "the cabin by the lake ".repeat(200);
        assert_eq!(e.tokens(&long, Kind::Note).len(), e.manifest.max_tokens);
        let v = e.embed(&long, Kind::Note);
        assert!(v.iter().all(|x| x.is_finite()));
        let empty = e.embed("", Kind::Note);
        assert_eq!(e.tokens("", Kind::Note).len(), 2);
        assert!(empty.iter().all(|x| x.is_finite()) && (empty.iter().map(|v| v * v).sum::<f32>().sqrt() - 1.0).abs() < 1e-5);
    }

    #[test]
    fn a_folder_that_is_not_a_model_says_why() {
        let dir = std::env::temp_dir().join(format!("kai-embed-none-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(Embedder::load(&dir).err().unwrap().contains("can't read"));
        std::fs::write(dir.join("config.json"), r#"{"hidden_size":16,"num_hidden_layers":1,"num_attention_heads":2,"intermediate_size":32,"max_position_embeddings":32,"vocab_size":10}"#).unwrap();
        std::fs::write(dir.join("tokenizer.json"), r#"{"normalizer":{"type":"NFC"},"pre_tokenizer":{"type":"Whitespace"},"model":{"type":"BPE","vocab":{}}}"#).unwrap();
        assert!(Embedder::load(&dir).err().unwrap().contains("isn't one this can run"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
