export function formatAIFeedback(value) {
  const source = typeof value === "string" ? value.slice(0, 6000) : "";
  return source
    .replace(/\r\n?/g, "\n")
    .replace(/\s*---+\s*/g, "\n")
    .replace(/#{1,6}\s+/g, "\n")
    .replace(/\s+-\s+(?=(?:\*\*|__|\*|_|\d+[.)]\s))/g, "\n• ")
    .replace(/\s+\d+[.)]\s+/g, "\n• ")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/^\s*\d+[.)]\s+/gm, "• ")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/_([^_\n]+)_/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .split("\n")
    .map(line => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}
