# Patient voice sources

English AI replies use the Piper-compatible `en_US-kusal-medium-q8` model, downloaded by the browser from Hugging Face at revision `7f64b6e5a9e2216df761a1097a6ffb371bf2496c`. Model card, provenance, and upstream license details: https://huggingface.co/okasi/piper-english-kusal-onnx-q8 . The model card notes its Lessac base; rights to underlying voice datasets may have additional restrictions.

German AI replies use Piper `de_DE-eva_k-x_low` from https://huggingface.co/rhasspy/piper-voices/tree/v1.0.0/de/de_DE/eva_k/x_low, trained on the M-AILABS dataset. Copyright (c) 2017–2019 original creators @ M-AILABS; copyright (c) I. Celeste Aurora Solak. License: BSD-2-Clause; see https://github.com/i-celeste-aurora/m-ailabs-dataset and https://github.com/i-celeste-aurora/m-ailabs-dataset/issues/10 .

Model files are fetched when a user requests speech. Inference and audio synthesis run on the user's device; the response text is not sent to the model host. Model-host availability, bandwidth, and browser capabilities affect playback. The AI conversation itself is processed separately through Groq.
