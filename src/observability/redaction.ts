const SENSITIVE_KEY_PATTERN = /(password|secret|token|authorization|credential|memberId|accountNumber|ssn)/i;
const SECRET_VALUE_PATTERN = /(Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9._-]+)/g;
const LONG_NUMBER_PATTERN = /\b\d{8,}\b/g;

export function redactSensitive<T>(value: T): T {
  return redact(value) as T;
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redact(entry));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        SENSITIVE_KEY_PATTERN.test(key) ? "[REDACTED:sensitive]" : redact(entry)
      ])
    );
  }

  if (typeof value === "string") {
    return value.replace(SECRET_VALUE_PATTERN, "[REDACTED:secret]").replace(LONG_NUMBER_PATTERN, "[REDACTED:number]");
  }

  return value;
}
