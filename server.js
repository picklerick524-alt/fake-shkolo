import "dotenv/config";
import express from "express";

const app = express();
app.use(express.json());
app.use(express.static("public"));

const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const GH = "https://api.github.com";
const ghHeaders = {
  Accept: "application/vnd.github+json",
  "User-Agent": "repo-chat",
  ...(process.env.GITHUB_TOKEN && { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }),
};

const SKIP = /(^|\/)(node_modules|dist|build|\.git|vendor|__pycache__)\//;
const TEXT = /\.(js|jsx|ts|tsx|py|java|go|rs|rb|php|c|h|cpp|cs|md|json|yml|yaml|toml|html|css|sh|sql|txt)$/i;
const cache = new Map(); // "owner/repo" -> { files, ts }

function parseRepo(input) {
  const m = String(input).trim().match(/(?:github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (!m) throw new Error("Невалиден адрес. Пример: vercel/next.js");
  return { owner: m[1], repo: m[2] };
}

async function gh(path) {
  const r = await fetch(GH + path, { headers: ghHeaders });
  if (!r.ok) throw new Error(`GitHub: ${r.status} ${(await r.text()).slice(0, 120)}`);
  return r.json();
}

async function loadRepo(owner, repo) {
  const key = `${owner}/${repo}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < 10 * 60_000) return hit;

  const info = await gh(`/repos/${owner}/${repo}`);
  const tree = await gh(`/repos/${owner}/${repo}/git/trees/${info.default_branch}?recursive=1`);
  const files = tree.tree
    .filter((f) => f.type === "blob" && TEXT.test(f.path) && !SKIP.test(f.path) && f.size < 60_000)
    .slice(0, 2000)
    .map((f) => ({ path: f.path, size: f.size, content: null }));
  const data = { info, branch: info.default_branch, files, ts: Date.now() };
  cache.set(key, data);
  return data;
}

async function fileContent(owner, repo, f) {
  if (f.content !== null) return f.content;
  const j = await gh(`/repos/${owner}/${repo}/contents/${encodeURIComponent(f.path).replace(/%2F/g, "/")}`);
  f.content = Buffer.from(j.content || "", "base64").toString("utf8");
  return f.content;
}

// Просто класиране на файлове по ключови думи от въпроса
function pickFiles(files, question, n = 8) {
  const words = [...new Set(question.toLowerCase().match(/[a-z0-9_.-]{3,}/g) || [])];
  return files
    .map((f) => {
      const p = f.path.toLowerCase();
      let s = words.reduce((a, w) => a + (p.includes(w) ? 3 : 0), 0);
      if (/readme/.test(p)) s += 2;
      if (/(package\.json|pyproject|go\.mod|cargo\.toml)$/.test(p)) s += 1;
      if (/^(src|app|lib)\//.test(p)) s += 0.5;
      return { f, s };
    })
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map((x) => x.f);
}

app.post("/api/load", async (req, res) => {
  try {
    const { owner, repo } = parseRepo(req.body.repo);
    const d = await loadRepo(owner, repo);
    res.json({
      name: d.info.full_name,
      description: d.info.description,
      stars: d.info.stargazers_count,
      language: d.info.language,
      files: d.files.length,
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { owner, repo } = parseRepo(req.body.repo);
    const messages = req.body.messages || [];
    const question = messages.filter((m) => m.role === "user").slice(-1)[0]?.content || "";
    const d = await loadRepo(owner, repo);

    const picked = pickFiles(d.files, question);
    const contents = await Promise.all(picked.map((f) => fileContent(owner, repo, f).catch(() => "")));
    const context = picked
      .map((f, i) => `### ${f.path}\n\`\`\`\n${contents[i].slice(0, 12_000)}\n\`\`\``)
      .join("\n\n");
    const tree = d.files.map((f) => f.path).slice(0, 400).join("\n");

    const system = `Ти си AI асистент за GitHub репото ${d.info.full_name}.
Описание: ${d.info.description || "—"}
Отговаряй на езика на потребителя, точно и кратко. Когато говориш за код, посочвай пътя на файла.
Ако нещо не е в предоставения контекст, кажи го ясно, вместо да гадаеш.

Структура на репото:
${tree}

Релевантни файлове:
${context}`;

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, system, messages }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error?.message || "Грешка от Anthropic API");
    res.json({
      reply: j.content.filter((b) => b.type === "text").map((b) => b.text).join("\n"),
      sources: picked.map((f) => `https://github.com/${owner}/${repo}/blob/${d.branch}/${f.path}`),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(process.env.PORT || 3000, () =>
  console.log(`Отвори http://localhost:${process.env.PORT || 3000}`)
);
