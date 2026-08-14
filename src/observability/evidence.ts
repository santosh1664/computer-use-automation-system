import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { redactSensitive } from "./redaction.js";

export type EvidenceEvent = {
  timestamp: string;
  level: "info" | "warn" | "error";
  event: string;
  data?: unknown;
};

export async function ensureEvidenceDir(evidenceDir: string): Promise<void> {
  await mkdir(evidenceDir, { recursive: true });
}

export async function writeJsonEvidence(evidenceDir: string, fileName: string, value: unknown): Promise<string> {
  await ensureEvidenceDir(evidenceDir);
  const filePath = path.join(evidenceDir, fileName);
  await writeFile(filePath, `${JSON.stringify(redactSensitive(value), null, 2)}\n`);
  return filePath;
}

export async function appendLog(events: EvidenceEvent[], event: Omit<EvidenceEvent, "timestamp">): Promise<void> {
  events.push({ timestamp: new Date().toISOString(), ...event });
}

export async function writeRunLog(evidenceDir: string, events: EvidenceEvent[]): Promise<string> {
  return writeJsonEvidence(evidenceDir, "run-log.json", events);
}

export function createRunId(prefix: string): string {
  return `${prefix}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
}
