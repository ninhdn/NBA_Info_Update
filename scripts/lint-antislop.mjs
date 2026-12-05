import fs from "node:fs";
import path from "node:path";

const SRC_DIR = path.join(process.cwd(), "src");

const FORBIDDEN_CLASSES = [
  "bg-gradient-to",
  "from-purple",
  "via-pink",
  "rounded-2xl",
  "rounded-3xl",
];

const EMOJI_REGEX = /\p{Extended_Pictographic}/u;

function collectFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      files.push(...collectFiles(full));
    } else if (/\.(ts|tsx|js|jsx|css)$/.test(e.name)) {
      files.push(full);
    }
  }
  return files;
}

function main() {
  const files = collectFiles(SRC_DIR);
  const violations = [];

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (EMOJI_REGEX.test(line)) {
        violations.push({
          file: path.relative(process.cwd(), file),
          line: idx + 1,
          rule: "NO_UNICODE_EMOJI",
          snippet: line.trim().slice(0, 100),
        });
      }
      for (const cls of FORBIDDEN_CLASSES) {
        if (line.includes(cls)) {
          violations.push({
            file: path.relative(process.cwd(), file),
            line: idx + 1,
            rule: `FORBIDDEN_CLASS:${cls}`,
            snippet: line.trim().slice(0, 100),
          });
        }
      }
    });
  }

  if (violations.length > 0) {
    console.error("ANTI-SLOP VISUAL LINTER FAILED:");
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] -> ${v.snippet}`);
    }
    process.exit(1);
  }

  console.log(
    `[PASS] Anti-Slop Visual Linter checked ${files.length} files under src/: 0 emojis, 0 forbidden classes.`,
  );
}

main();
