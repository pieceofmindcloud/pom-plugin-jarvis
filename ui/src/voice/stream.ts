/**
 * Local-agreement streaming transcription: only commit a word after it is
 * present at the beginning of two consecutive rolling-window hypotheses.
 * Previously committed words are removed when the rolling window overlaps.
 */
export type StreamWord = { text: string; key: string };

export function streamWords(text: string): StreamWord[] {
  return (text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []).map((word) => ({
    text: word,
    key: word.toLocaleLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""),
  }));
}

function commonPrefix(a: StreamWord[], b: StreamWord[]): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length].key === b[length].key) length += 1;
  return length;
}

/** How much of `prefix` already appears at the end of the committed history. */
function committedOverlap(committed: string[], prefix: StreamWord[]): number {
  const limit = Math.min(committed.length, prefix.length);
  for (let length = limit; length > 0; length -= 1) {
    let matches = true;
    for (let i = 0; i < length; i += 1) {
      if (committed[committed.length - length + i] !== prefix[i].key) {
        matches = false;
        break;
      }
    }
    if (matches) return length;
  }
  return 0;
}

export class StreamAgreement {
  private previous: StreamWord[] | null = null;
  private committed: string[] = [];

  /** Seed the first wake-window hypothesis; optionally mark it already delivered. */
  seed(text: string, alreadyCommitted = false): void {
    const words = streamWords(text);
    if (words.length > 0) {
      this.previous = words;
      if (alreadyCommitted) this.committed = words.map((word) => word.key).slice(-64);
    }
  }

  /** Return only newly stable words. */
  accept(text: string): string {
    const current = streamWords(text);
    if (current.length === 0) {
      this.previous = current;
      return "";
    }
    const stable = this.previous ? commonPrefix(this.previous, current) : 0;
    this.previous = current;
    if (stable === 0) return "";

    const agreed = current.slice(0, stable);
    const overlap = committedOverlap(this.committed, agreed);
    const fresh = agreed.slice(overlap);
    if (fresh.length === 0) return "";
    this.committed.push(...fresh.map((word) => word.key));
    // A rolling window cannot reasonably need an unbounded de-duplication list.
    this.committed = this.committed.slice(-64);
    return fresh.map((word) => word.text).join(" ");
  }

  reset(): void {
    this.previous = null;
    this.committed = [];
  }
}
