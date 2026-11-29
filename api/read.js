/* Interpret AI: server function (runs on Vercel, not in the browser).
   The app sends a photo here; this function adds the Claude API key, which lives only in
   Vercel's interpretAIKey environment variable, asks Claude to read it, and streams the
   answer back. Users never see or enter a key. */

const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const MAX_IMAGE_CHARS = 4_000_000;      // ~3 MB photo; Vercel accepts request bodies up to ~4.5 MB
const PER_IP_PER_HOUR = 15;             // best-effort limit so a shared link can't drain the credits
const hits = new Map();                 // ip -> [timestamps] (kept per server instance)

/* ---------- What we ask Claude for ---------- */
const NOTE_KEYS=["none","name","place","nonsense","same","old","opposite","trade"];
const SCHEMA={type:"object",additionalProperties:false,
  required:["readable","photo_quality","quality_note","title","description","language","language_name","lines","translation"],
  properties:{
    readable:{type:"boolean",description:"false if no text can be read at all"},
    photo_quality:{type:"string",enum:["good","blurry","faded","dark","partial"]},
    quality_note:{type:"string",description:"One short sentence about photo quality problems, or empty"},
    title:{type:"string",description:"Short descriptive title, e.g. 'Letter to Margaret'"},
    description:{type:"string",description:"e.g. 'German · handwritten letter · about 1890'"},
    language:{type:"string",description:"ISO 639-1 code of the document's main language"},
    language_name:{type:"string",description:"English name of that language"},
    lines:{type:"array",description:"Every line of text, top to bottom, in reading order",items:{type:"object",additionalProperties:false,required:["paragraph_start","words"],
      properties:{paragraph_start:{type:"boolean"},
        words:{type:"array",items:{type:"object",additionalProperties:false,required:["text","box","meaning","flag","tag","why","alternatives"],
          properties:{text:{type:"string",description:"The word exactly as written, with attached punctuation"},
            box:{type:"array",items:{type:"number"},description:"[x1, y1, x2, y2] pixel coordinates of THIS word"},
            meaning:{type:"string",description:"Short English meaning if the document is not in English, else empty"},
            flag:{type:"string",enum:["none","low","medium"],description:"none = confident; low = not sure; medium = fairly sure but worth checking"},
            tag:{type:"string",description:"For a flagged word: a unique tag U1, U2, U3… in reading order. Empty if flag is none."},
            why:{type:"string",description:"For a flagged word: why THIS word is hard to read. Empty if flag is none."},
            alternatives:{type:"array",description:"For a flagged word: possible readings of THIS word, best first; the first is exactly text. [] if flag is none.",
              items:{type:"object",additionalProperties:false,required:["text","translation","note"],
                properties:{text:{type:"string"},translation:{type:"string",description:"English text that replaces this word's {tag} placeholder in the translation if this reading is right. Empty if the document is in English."},
                  note:{type:"string",enum:NOTE_KEYS}}}}}}}}}},
    translation:{type:"array",items:{type:"string"},description:"English translation, one string per paragraph. Empty if the document is in English."}
  }};
function instructions(w,h){ return `You are the reading engine of Interpret, an app that helps people read old handwritten and printed documents (family letters, certificates, records), including ones in languages they don't speak. The user reads English.

The image is ${w}×${h} pixels. Transcribe it and return JSON that matches the schema.

Transcription
- List every line of the document's text, top to bottom, in reading order. Include printed and handwritten text. Skip decorative flourishes and text inside illustrations.
- Write each word exactly as it appears: keep old spellings, abbreviations and capitalization. Keep punctuation attached to its word. Keep a word split across lines as two parts (e.g. "Adjourn-" and "ments").
- Mark paragraph_start true for the first line of each paragraph or separate block (such as a signature).
- box: the word's bounding box as [x1, y1, x2, y2] in pixel coordinates of this ${w}×${h} image (top-left and bottom-right corners). Make boxes tight around the word's ink.

Uncertain words (marked on the word itself)
- Set flag on a word when you genuinely can't be sure of it: ambiguous letters, faded or blurry ink, names, places, numbers and dates, or where a different reading would change the meaning. Don't flag words you're confident about. Usually 3–12 per page. For every other word, flag is "none", tag and why are "", and alternatives is [].
- flag: "low" if you're not sure, "medium" if fairly sure but worth checking.
- why, alternatives and note always describe THAT SAME word. The first alternative must be exactly the word's text.
- why: say in plain words what makes this word hard to read, and why it matters if it does.
- alternatives: 2–3 plausible readings of this word, best first.
- note for each alternative: "name", "place", "nonsense" (doesn't make sense here), "same" (same meaning), "old" (older spelling), "opposite" (opposite meaning), "trade", or "none".
- tag: give each flagged word a unique tag U1, U2, U3… in reading order.

Translation (only if the document is not in English)
- translation: a natural English translation, one string per paragraph, in the same order as the paragraphs.
- Wherever a flagged word's meaning appears, write its tag in braces, e.g. {U1}, instead of the words. Use each tag exactly once.
- For each alternative of a flagged word, translation is the English text that replaces its {tag} if that reading is correct, worded to fit the sentence.
- For every word, meaning is a short English gloss of that word in context (for names: "a surname", etc.).
If the document is in English: translation is [], and every meaning and alternative translation is "".

Photo quality
- photo_quality: "good", or the main problem. readable is false only if no text can be read at all; then lines is [].`; }


/* ---------- The request handler ---------- */
module.exports = async function handler(req, res) {
  const fail = (status, type, message) => res.status(status).json({ error: { type, message } });
  if (req.method !== "POST") return fail(405, "method", "Use POST.");

  // the key is stored in Vercel's Environment Variables as interpretAIKey (ANTHROPIC_API_KEY also works)
  const key = process.env.interpretAIKey || process.env.ANTHROPIC_API_KEY;
  if (!key) return fail(500, "config", "The app's Claude key isn't set up. Add interpretAIKey in Vercel's Environment Variables, then redeploy.");

  // only accept requests from this app's own pages
  const origin = req.headers.origin;
  if (origin) { try { if (new URL(origin).host !== req.headers.host) return fail(403, "origin", "Not allowed."); } catch (e) { return fail(403, "origin", "Not allowed."); } }

  // gentle per-visitor limit
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  const now = Date.now(), recent = (hits.get(ip) || []).filter(t => now - t < 3600_000);
  if (recent.length >= PER_IP_PER_HOUR) return fail(429, "rate_limit_error", "Too many photos from this device in the last hour.");
  recent.push(now); hits.set(ip, recent);

  const { image, w, h } = req.body || {};
  if (typeof image !== "string" || !image.length || image.length > MAX_IMAGE_CHARS) return fail(400, "image", "The photo is missing or too large.");
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 50 || h < 50 || w > 2576 || h > 2576) return fail(400, "image", "Unexpected photo size.");

  let upstream;
  try {
    upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2026-10-21" },
      body: JSON.stringify({
        model: MODEL, max_tokens: 20000, stream: true, system: instructions(w, h),
        messages: [{ role: "user", content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } },
          { type: "text", text: "Read this document." } ] }],
        output_config: { format: { type: "json_schema", schema: SCHEMA } }
      })
    });
  } catch (e) { return fail(502, "network", "Couldn't reach Claude."); }

  if (!upstream.ok) {                       // pass Claude's error through so the app can explain it
    const text = await upstream.text();
    res.status(upstream.status).setHeader("content-type", "application/json");
    return res.send(text);
  }
  // stream Claude's answer straight back to the app
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const reader = upstream.body.getReader();
  for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(Buffer.from(value)); }
  res.end();
};
