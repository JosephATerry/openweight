// Browser counterpart of src/openweight_platform/voice/speech_text.py. It
// changes only what is spoken; the written answer keeps its citations.
// No regex lookbehind: older Safari could not load the site at all with it.

export function toSpeechText(answer: string): string {
  const spoken: string[] = [];
  for (const raw of answer.split(/\r?\n/)) {
    const line = raw
      .replace(/\s*\[[A-Za-z0-9][A-Za-z0-9_-]*#\d+\]/g, "")
      .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, "$1")
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, "")
      .replace(/\*\*|__|`/g, "")
      .replace(/(^|\W)[*_](?=\S)/g, "$1")
      .replace(/(\S)[*_](?!\w)/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\s+([.,;:!?])/g, "$1");
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    // A bullet or heading without punctuation still needs a spoken pause.
    spoken.push(/[.!?:;]$/.test(line) ? line : `${line}.`);
  }
  return spoken.join(" ");
}

/**
 * Pieces short enough for every browser. Sentences stay together where they
 * fit, because each new piece adds a pause and resets the intonation.
 */
export function splitForSpeech(text: string, maximum = 200): string[] {
  const pieces: string[] = [];
  let piece = "";
  const add = (part: string) => {
    if (piece && piece.length + 1 + part.length > maximum) {
      pieces.push(piece);
      piece = part;
    } else piece = piece ? `${piece} ${part}` : part;
  };
  for (const sentence of text.replace(/([.!?])\s+/g, "$1\n").split("\n")) {
    if (sentence.length <= maximum) { if (sentence) add(sentence); }
    else sentence.split(/\s+/).filter(Boolean).forEach(add);
  }
  if (piece) pieces.push(piece);
  return pieces;
}
