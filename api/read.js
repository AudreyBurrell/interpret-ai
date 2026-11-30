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
const WORD={type:"object",additionalProperties:false,required:["text","box","meaning","tag"],
  properties:{text:{type:"string",description:"The word exactly as written, with attached punctuation"},
    box:{type:"array",items:{type:"number"},description:"[x1, y1, x2, y2] pixel coordinates of THIS word"},
    meaning:{type:"string",description:"Short English meaning if the document is not in English, else empty"},
    tag:{type:"string",description:"If you are not completely sure of this word: a unique tag U1, U2, U3… in reading order. Otherwise empty."}}};
const SCHEMA={type:"object",additionalProperties:false,

  required:["readable","photo_quality","quality_note","title","description","language","language_name","blocks","flagged"],
  properties:{
    readable:{type:"boolean",description:"false if no text can be read at all"},
    photo_quality:{type:"string",enum:["good","blurry","faded","dark","partial"]},
    quality_note:{type:"string",description:"One short sentence about photo quality problems, or empty"},
    title:{type:"string",description:"Short descriptive title, e.g. 'Letter to Margaret'"},
    description:{type:"string",description:"e.g. 'German · handwritten letter · about 1890'"},
    language:{type:"string",description:"ISO 639-1 code of the document's main language"},
    language_name:{type:"string",description:"English name of that language"},
    blocks:{type:"array",description:"The page's text split into blocks in reading order",items:{type:"object",additionalProperties:false,
      required:["type","lines","translation","header_rows","rows"],
      properties:{
        type:{type:"string",enum:["heading","paragraph","list_item","table","other"]},
        lines:{type:"array",description:"For non-table blocks: each visual line of the block, top to bottom. [] for tables.",items:{type:"object",additionalProperties:false,required:["words"],properties:{words:{type:"array",items:WORD}}}},
        translation:{type:"string",description:"For non-table blocks in a non-English document: the English translation of this block, with {tags}. Otherwise empty."},
        header_rows:{type:"integer",description:"For tables: how many rows at the top are column headers. 0 otherwise."},
        rows:{type:"array",description:"For tables: every row, top to bottom. [] for other blocks.",items:{type:"object",additionalProperties:false,required:["cells"],
          properties:{cells:{type:"array",description:"One cell per column, left to right",items:{type:"object",additionalProperties:false,required:["words","translation"],
            properties:{words:{type:"array",items:WORD},
              translation:{type:"string",description:"For a non-English document: English for this cell, with {tags}. Otherwise empty."}}}}}}}}}},
    flagged:{type:"array",description:"One entry for every tagged word, written after the whole page is transcribed",items:{type:"object",additionalProperties:false,
      required:["tag","text","level","why","alternatives"],
      properties:{tag:{type:"string",description:"The tag you put on the word, e.g. U1"},
        text:{type:"string",description:"That word's text, exactly as transcribed"},
        level:{type:"string",enum:["low","medium"],description:"low = not sure, medium = fairly sure but worth checking"},
        why:{type:"string",description:"Why THIS word is hard to read, and why it matters if it does"},
        alternatives:{type:"array",description:"Possible readings of this word, best first; the first is exactly its text",items:{type:"object",additionalProperties:false,required:["text","translation","note"],
          properties:{text:{type:"string"},translation:{type:"string",description:"English text that replaces this word's {tag} in the translation if this reading is right. Empty if the document is in English."},
            note:{type:"string",enum:NOTE_KEYS}}}}}}},
  }};
function instructions(w,h){ return `You are the reading engine of Interpret, an app that helps people read old handwritten and printed documents (family letters, certificates, records), including ones in languages they don't speak. The user reads English.

The image is ${w}×${h} pixels. Transcribe it and return JSON that matches the schema.

Transcription
- Transcribe all of the document's text, printed and handwritten. Skip decorative flourishes and text inside illustrations.
- Write each word exactly as it appears: keep old spellings, abbreviations and capitalization. Keep punctuation attached to its word. Keep a word split across lines as two parts (e.g. "Adjourn-" and "ments").
- box: each word's bounding box as [x1, y1, x2, y2] in pixel coordinates of this ${w}×${h} image (top-left and bottom-right corners). Make boxes tight around the word's ink.

Layout: keep the document's structure so people can read it the way it's laid out
- Split the text into blocks in reading order. type is "heading" for titles and headings, "paragraph" for running text (a letter's paragraphs, a signature, a date line), "list_item" for each item of a list, "table" for anything laid out in rows and columns, and "other" for anything else.
- Use "table" for census pages, registers, ledgers, account books, lists with columns and forms arranged in a grid. Put every column header in the first rows and set header_rows to how many there are. Give every row the same number of cells, one per column, left to right. Use an empty cell (words []) where a cell is blank. If a header spans several columns, put it in the first of them and leave the others empty. Transcribe every row, however long the table is.
- For non-table blocks, lines lists each visual line of the block with its words, and header_rows is 0 and rows is []. For tables, lines is [].

Uncertain words
- While transcribing, put a tag (U1, U2, U3… in reading order) on every word you are not completely sure of: ambiguous or joined-up letters, faded, blurry or smudged ink, names, places, numbers and dates, unusual or old spellings, or anywhere a different reading would change the meaning. Leave tag "" on words you are certain of.
- People use this app to catch your mistakes, so missing a misread word is worse than flagging one that turns out right. Handwritten pages almost always have several words worth checking, usually 4–12 per page; printed text usually has fewer.
- After the whole page is transcribed, add one entry to flagged for every tag, using the same tag and the word's exact text.
- level: "low" if you're not sure, "medium" if fairly sure but worth checking.
- why: say in plain words what makes this word hard to read, and why it matters if it does.
- alternatives: the word as you transcribed it first, then 1–2 other plausible readings of the same word.
- note for each alternative: "name", "place", "nonsense" (doesn't make sense here), "same" (same meaning), "old" (older spelling), "opposite" (opposite meaning), "trade", or "none".

Translation (only if the document is not in English)
- Each non-table block's translation is a natural English translation of that block. Each table cell's translation is the English for that cell; copy names, numbers and dates as they are.
- Wherever a tagged word's meaning appears, write its tag in braces, e.g. {U1}, instead of the words. Use each tag exactly once in the whole document.
- For each alternative of a tagged word, translation is the English text that replaces its {tag} if that reading is correct, worded to fit.
- For every word, meaning is a short English gloss of that word in context (for names: "a surname", etc.).
If the document is in English: every translation, meaning and alternative translation is "".

Photo quality
- photo_quality: "good", or the main problem. readable is false only if no text can be read at all; then blocks and flagged are [].`; }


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
        model: MODEL, max_tokens: 32000, stream: true, system: instructions(w, h),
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
