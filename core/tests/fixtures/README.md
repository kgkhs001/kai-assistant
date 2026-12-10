# What `cargo test` checks the embedder against

`tiny-bert/` is a made-up model of the same kind as the real one (BERT: two layers, sixteen numbers wide), small
enough to keep in the repo. Its answers were not worked out by the code under test:

- `tokenizer.json`: a 717-token subset of all-MiniLM-L6-v2's vocabulary, written by the `tokenizers` library.
- `tokens.json`: forty awkward texts (accents, CJK, emoji, punctuation runs, very long words, control characters) and
  the token numbers the `tokenizers` library gives for each. `embed.rs` has to give the same.
- `model.safetensors`, `config.json`, `kai-embed.json`: random weights, with an extra integer tensor of the kind real
  files carry, to make sure it's skipped.
- `vectors.json`: eight texts and the vectors a separate implementation (plain NumPy, written from the BERT paper's
  equations) gives for them with those weights. `embed.rs` has to agree to within 0.00002 in every number.

The real model is checked the same way, against ONNX Runtime, when it's installed: `mac/install.sh` asks the core
for three known texts and compares what comes back before the engine is pointed at the model.

The script that made these (`make.py`: needs Python with `tokenizers`, `numpy` and `safetensors`) is not in the repo;
regenerating is only needed if the fixture's shape changes.
