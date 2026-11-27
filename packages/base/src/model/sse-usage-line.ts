/** Bounded JSON projection for usage observation; response bytes are never changed.
 * String values (output, encrypted content, descriptions) are discarded before JSON.parse,
 * while structural fields and counters remain available on terminal events.
 */
export function createUsageLineReader(observe: (value: unknown) => void) {
  let line = "", token = "", quoted = false, escaped = false, longString = false, discarded = false;
  let pendingString: string | undefined;
  const append = (value: string) => {
    if (line.length + value.length > 65536) { line = ""; discarded = true; }
    else line += value;
  };
  return (text: string) => {
    for (const character of text) {
      if (pendingString !== undefined && !/\s/.test(character)) {
        append(character === ":" ? pendingString : '""');
        pendingString = undefined;
      }
      if (character === "\n") {
        if (!discarded && !quoted && line.startsWith("data:")) {
          try { observe(JSON.parse(line.slice(5).trim())); } catch { /* Non-JSON event. */ }
        }
        line = ""; token = ""; quoted = false; escaped = false; longString = false; discarded = false; pendingString = undefined;
        continue;
      }
      if (discarded) continue;
      if (!quoted) {
        if (character === '"') { quoted = true; token = '"'; }
        else append(character);
        continue;
      }
      if (!longString) {
        token += character;
        if (token.length > 4096) { token = ""; longString = true; }
      }
      if (escaped) { escaped = false; continue; }
      if (character === "\\") { escaped = true; continue; }
      if (character === '"') {
        pendingString = longString ? '""' : token;
        quoted = false; token = ""; longString = false;
      }
    }
  };
}
