import { existsSync, readFileSync } from "node:fs";

// Simple KEY=VALUE parser; real environment variables win over the file.
export function loadEnv(path = ".env"): void {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    const value = parseValue(line.slice(eq + 1).trim());
    if (value && process.env[key] === undefined) process.env[key] = value;
  }
}

// Quoted values end at the closing quote; bare values lose a trailing " # comment".
function parseValue(v: string): string {
  const q = v[0];
  if (q === '"' || q === "'") {
    const end = v.indexOf(q, 1);
    if (end > 0) return v.slice(1, end);
  }
  for (let i = 0; i < v.length; i++) {
    if (v[i] === "#" && (i === 0 || v.charAt(i - 1).trim() === "")) return v.slice(0, i).trim();
  }
  return v.trim();
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; add it to .env (see .env.example)`);
  return value;
}
