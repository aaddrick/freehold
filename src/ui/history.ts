import fs from "node:fs";
import path from "node:path";
import { homeDir } from "../config.js";

const MAX = 1000;

/** Input history, one JSON string per line in ~/.freehold/history. */
export class History {
  items: string[] = [];
  private file = path.join(homeDir(), "history");

  constructor() {
    try {
      this.items = fs
        .readFileSync(this.file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l) as string;
          } catch {
            return l;
          }
        });
    } catch {
      this.items = [];
    }
  }

  add(entry: string): void {
    if (!entry.trim() || this.items[this.items.length - 1] === entry) return;
    this.items.push(entry);
    if (this.items.length > MAX) this.items = this.items.slice(-MAX);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, this.items.map((i) => JSON.stringify(i)).join("\n") + "\n");
    } catch {
      // history is best effort
    }
  }

  /** Newest entry before index `before` containing `query`, or -1. */
  search(query: string, before = this.items.length): number {
    for (let i = Math.min(before, this.items.length) - 1; i >= 0; i--) {
      if (this.items[i]!.includes(query)) return i;
    }
    return -1;
  }
}
