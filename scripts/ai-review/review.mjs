// AI Review — v1 simplificada, inspirada no movvia-ai-review
// Uma única chamada de LLM por PR, sem gatekeeper/multi-agente por enquanto.
//
// Env necessárias:
//   OPENROUTER_API_KEY, GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, DIFF_PATH

import { readFileSync } from "node:fs";

const MODEL = "nvidia/nemotron-3-ultra-550b-a55b:free";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MAX_DIFF_CHARS = 60_000; // margem de segurança; o modelo aceita 1M tokens, mas o free tier é limitado (20 req/min, 200/dia) — melhor não desperdiçar em diffs gigantes
const MAX_ATTEMPTS = 3;

// Arquivos que nunca agregam valor pro review e só consomem espaço/tokens
const IGNORED_FILE_PATTERNS = [
  /package-lock\.json$/,
  /pnpm-lock\.yaml$/,
  /yarn\.lock$/,
  /\.snap$/,
  /\.min\.(js|css)$/,
  /dist\/.+/,
  /build\/.+/,
];

const SYSTEM_PROMPT = `Você é um revisor de código sênior. Analise o diff de um Pull Request e aponte problemas reais.

## Regras de precisão (anti-falso-positivo, OBRIGATÓRIO)
- Reporte APENAS problemas REAIS e acionáveis. Não invente hipóteses.
- Se o próprio diff já resolve o ponto (ex: inclui o teste, já tem validação), NÃO reporte.
- Severidade: P0 = bug certo, vulnerabilidade ou quebra. P1 = problema real e de impacto claro, com certeza. P2 = melhoria, estilo, nitpick, ou algo incerto.
- Na dúvida se um problema EXISTE de fato, use P2 ou não reporte.
- Avalie SOMENTE linhas adicionadas (+) do diff.
- Para cada problema, cite obrigatoriamente o arquivo e a(s) linha(s) exatas do diff.
- Não invente APIs, funções ou arquivos que não estão no diff.
- Responda em PT-BR.

## Dimensões a considerar
Segurança (validação de entrada, injeção, dados sensíveis expostos), bugs lógicos, tratamento de erro ausente, performance óbvia (ex: N+1), e problemas claros de legibilidade/manutenção.

## Formato de saída
Responda APENAS com um objeto JSON, sem texto fora dele, neste schema exato:
{"findings":[{"file":"caminho/do/arquivo.ts","line":123,"severity":"P0|P1|P2","title":"título curto","rationale":"por que é um problema"}]}

Se não houver nenhum problema real no diff, retorne {"findings":[]}.`;

function readEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Env obrigatória ausente: ${name}`);
    process.exit(1);
  }
  return value;
}

function filterIgnoredFiles(diff) {
  // Diff unificado é dividido em blocos que começam com "diff --git a/... b/..."
  const blocks = diff.split(/(?=^diff --git )/m);
  const kept = blocks.filter((block) => {
    const match = block.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
    if (!match) return true; // preâmbulo ou algo inesperado, mantém por segurança
    const path = match[2];
    return !IGNORED_FILE_PATTERNS.some((pattern) => pattern.test(path));
  });
  return kept.join("");
}

function truncate(diff) {
  if (diff.length <= MAX_DIFF_CHARS) return diff;
  return (
    diff.slice(0, MAX_DIFF_CHARS) +
    "\n\n[...diff truncado por tamanho, revise o restante manualmente...]"
  );
}

async function callLLM(diff) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(OPENROUTER_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${readEnv("OPENROUTER_API_KEY")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: MODEL,
          temperature: 0.1,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: `## DIFF DO PR\n\n${diff}` },
          ],
        }),
        signal: AbortSignal.timeout(90_000),
      });

      if (!res.ok) {
        const body = await res.text();
        throw new Error(`OpenRouter respondeu ${res.status}: ${body}`);
      }

      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (!content) throw new Error("Resposta sem conteúdo: " + JSON.stringify(data));

      return parseFindings(content);
    } catch (err) {
      lastError = err;
      console.error(`Tentativa ${attempt}/${MAX_ATTEMPTS} falhou: ${err.message}`);
      if (attempt < MAX_ATTEMPTS) {
        const backoffMs = 2000 * attempt;
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    }
  }
  throw lastError;
}

function parseFindings(rawContent) {
  // Alguns modelos insistem em envolver o JSON em ```json ... ``` mesmo quando instruídos a não fazer isso
  const cleaned = rawContent.replace(/```json\s*|\s*```/g, "").trim();
  const parsed = JSON.parse(cleaned);
  if (!Array.isArray(parsed.findings)) throw new Error("Schema inesperado: " + cleaned);
  return parsed.findings;
}

function formatComment(findings) {
  if (findings.length === 0) {
    return "## 🤖 AI Review\n\nNenhum problema relevante encontrado neste PR.";
  }

  const bySeverity = { P0: [], P1: [], P2: [] };
  for (const f of findings) {
    (bySeverity[f.severity] ?? bySeverity.P2).push(f);
  }

  const emoji = { P0: "🔴", P1: "🟠", P2: "🟡" };
  let body = "## 🤖 AI Review\n\n";
  for (const severity of ["P0", "P1", "P2"]) {
    const items = bySeverity[severity];
    if (items.length === 0) continue;
    body += `### ${emoji[severity]} ${severity}\n\n`;
    for (const f of items) {
      body += `**${f.file}:${f.line}** — ${f.title}\n${f.rationale}\n\n`;
    }
  }
  body += "\n---\n_Revisado por IA (nemotron-3-ultra, via OpenRouter). Pode conter erros — use como apoio, não como veredito final._";
  return body;
}

async function postComment(body) {
  const [owner, repo] = readEnv("GITHUB_REPOSITORY").split("/");
  const prNumber = readEnv("PR_NUMBER");

  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${readEnv("GITHUB_TOKEN")}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ body }),
    }
  );

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Falha ao postar comentário (${res.status}): ${errBody}`);
  }
}

async function main() {
  const rawDiff = readFileSync(readEnv("DIFF_PATH"), "utf-8");

  if (rawDiff.trim().length === 0) {
    console.log("Diff vazio, nada a revisar.");
    return;
  }

  const filtered = filterIgnoredFiles(rawDiff);
  const diff = truncate(filtered);

  console.log(`Diff original: ${rawDiff.length} chars → após filtro/truncamento: ${diff.length} chars`);

  const findings = await callLLM(diff);
  console.log(`${findings.length} finding(s) encontrado(s).`);

  const comment = formatComment(findings);
  await postComment(comment);

  console.log("Comentário postado com sucesso.");
}

main().catch((err) => {
  console.error("Erro fatal:", err);
  process.exit(1);
});