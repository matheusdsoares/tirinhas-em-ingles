import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

export const runtime = "nodejs";

const requestSchema = z.object({
  cenario: z.enum([
    "No restaurante", "Chegando no trabalho", "Saindo do trabalho",
    "Pedindo informação", "Na cafeteria", "No supermercado",
    "No aeroporto", "Cenário aleatório"
  ]),
  nivel: z.enum(["simples", "medio"]),
  palavrasRecorrentes: z.array(z.string().trim().min(1).max(40)).max(5).default([])
});

const palavraSchema = z.object({
  texto: z.string(),
  traducao: z.string(),
  repetida: z.boolean()
});

const quadroSchema = z.object({
  numero: z.number().int().min(1).max(4),
  personagem: z.string(),
  papel: z.enum(["personagem_a", "personagem_b"]),
  frase_completa_en: z.string(),
  traducao_livre_pt: z.string(),
  palavras: z.array(palavraSchema).min(1)
});

const tirinhaSchema = z.object({
  cenario: z.string(),
  nivel: z.enum(["simples", "medio"]),
  palavras_chave_novas: z.array(z.string()).min(3).max(5),
  quadros: z.array(quadroSchema).length(4)
});

const tirinhaJsonSchema = {
  type: "OBJECT",
  properties: {
    cenario: { type: "STRING" },
    nivel: { type: "STRING", enum: ["simples", "medio"] },
    palavras_chave_novas: { type: "ARRAY", items: { type: "STRING" } },
    quadros: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          numero: { type: "INTEGER" },
          personagem: { type: "STRING" },
          papel: { type: "STRING", enum: ["personagem_a", "personagem_b"] },
          frase_completa_en: { type: "STRING" },
          traducao_livre_pt: { type: "STRING" },
          palavras: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                texto: { type: "STRING" },
                traducao: { type: "STRING" },
                repetida: { type: "BOOLEAN" }
              },
              required: ["texto", "traducao", "repetida"]
            }
          }
        },
        required: ["numero", "personagem", "papel", "frase_completa_en", "traducao_livre_pt", "palavras"]
      }
    }
  },
  required: ["cenario", "nivel", "palavras_chave_novas", "quadros"]
} as const;


function parseDurationMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = value.match(/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
  if (!match || !match[0]) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  const total = (hours * 3600 + minutes * 60 + seconds) * 1000;
  return Number.isFinite(total) && total > 0 ? total : null;
}

function getQuotaWait(errorBody: string): { retryAt: string | null; estimated: boolean } {
  try {
    const parsed = JSON.parse(errorBody);
    const error = parsed?.error ?? parsed;
    const details = Array.isArray(error?.details) ? error.details : [];
    const info = details.find((item: { [key: string]: unknown }) =>
      String(item?.["@type"] ?? "").includes("ErrorInfo")
    );
    const metadata = info?.metadata ?? {};
    const resetTimestamp = typeof metadata?.quotaResetTimeStamp === "string"
      ? Date.parse(metadata.quotaResetTimeStamp)
      : NaN;
    if (Number.isFinite(resetTimestamp) && resetTimestamp > Date.now()) {
      return { retryAt: new Date(resetTimestamp).toISOString(), estimated: false };
    }

    const resetDelay = parseDurationMs(metadata?.quotaResetDelay);
    if (resetDelay) {
      return { retryAt: new Date(Date.now() + resetDelay).toISOString(), estimated: false };
    }

    const message = String(error?.message ?? "");
    const messageReset = message.match(/(?:quota|limit).{0,80}?(?:reset|renov|available).{0,30}?(?:after|in)\s+(\d+(?:\.\d+)?h)?\s*(\d+(?:\.\d+)?m)?\s*(\d+(?:\.\d+)?s)?/i)
      ?? message.match(/(?:reset|renov).{0,30}?(?:after|in)\s+(\d+(?:\.\d+)?h)?\s*(\d+(?:\.\d+)?m)?\s*(\d+(?:\.\d+)?s)?/i);
    if (messageReset) {
      const duration = parseDurationMs(`${messageReset[1] || ""}${messageReset[2] || ""}${messageReset[3] || ""}`);
      if (duration) return { retryAt: new Date(Date.now() + duration).toISOString(), estimated: false };
    }

    // RetryInfo can be misleading for daily quotas (sometimes it says only 1s).
    const quotaFailures = details.find((item: { [key: string]: unknown }) =>
      String(item?.["@type"] ?? "").includes("QuotaFailure")
    );
    const violations = Array.isArray(quotaFailures?.violations) ? quotaFailures.violations : [];
    const isDailyQuota = violations.some((item: { [key: string]: unknown }) =>
      /PerDay|requests_per_day|daily/i.test(String(item?.quotaId ?? "") + " " + String(item?.quotaMetric ?? ""))
    );
    if (!isDailyQuota) {
      const retryInfo = details.find((item: { [key: string]: unknown }) =>
        String(item?.["@type"] ?? "").includes("RetryInfo")
      );
      const retryDelay = parseDurationMs(retryInfo?.retryDelay);
      if (retryDelay) {
        return { retryAt: new Date(Date.now() + retryDelay).toISOString(), estimated: true };
      }
    }
  } catch {
    // Resposta de erro sem JSON válido: não inventa um prazo.
  }
  return { retryAt: null, estimated: false };
}

export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GeminiKey;
    if (!apiKey) {
      return NextResponse.json(
        { error: "A variável GEMINI_API_KEY não foi configurada na Vercel." },
        { status: 500 }
      );
    }

    const body: unknown = await request.json();
    const parsedRequest = requestSchema.safeParse(body);
    if (!parsedRequest.success) {
      return NextResponse.json(
        { error: "Dados inválidos.", details: parsedRequest.error.flatten() },
        { status: 400 }
      );
    }

    const { cenario, nivel, palavrasRecorrentes } = parsedRequest.data;
    const levelInstructions = nivel === "simples"
      ? "Use inglês iniciante A1-A2: frases curtas, presente simples, vocabulário essencial e construções diretas. Evite estruturas gramaticais complexas."
      : "Use inglês A2-B1: frases naturais, misture presente, passado e futuro quando fizer sentido, inclua expressões idiomáticas comuns e phrasal verbs básicos. Mantenha o diálogo fácil de entender.";

    const recurringInstruction = palavrasRecorrentes.length
      ? `PALAVRAS QUE PRECISAM SER RECICLADAS NESTA TIRINHA: ${palavrasRecorrentes.join(", ")}.
Use todas essas palavras exatamente como palavras em inglês dentro das falas, de forma natural e contextualizada. Na lista "palavras", marque repetida=true em cada token que corresponda a uma dessas palavras (ignorando maiúsculas/minúsculas e pontuação). Não marque outras palavras como repetidas.`
      : "Ainda não há vocabulário anterior. Marque repetida=false em todas as palavras.";

    const prompt = `Você é um professor de inglês especializado em diálogos cotidianos para falantes brasileiros.
Crie uma tirinha didática com EXATAMENTE 4 quadros em sequência, com começo, desenvolvimento e conclusão.
CENÁRIO: ${cenario}.
NÍVEL: ${nivel}.
${levelInstructions}
${recurringInstruction}

Regras obrigatórias:
1. Use dois personagens consistentes, alternando as falas entre personagem_a e personagem_b.
2. Cada quadro contém uma única fala curta e natural, em inglês americano.
3. "palavras" deve dividir frase_completa_en em tokens na ordem original. Preserve pontuação junto ao token correspondente. Cada token precisa de uma tradução contextual curta em português. Contrações podem permanecer como um token.
4. A tradução deve refletir o sentido daquela frase, não uma tradução isolada de dicionário. Exemplo: "bill" em restaurante = "conta".
5. "palavras_chave_novas" deve conter de 3 a 5 palavras úteis presentes nas falas, excluindo as palavras recorrentes enviadas.
6. Retorne somente JSON válido no formato solicitado.`;

    const models = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
    const requestBody = JSON.stringify({
      systemInstruction: {
        parts: [{ text: "Gere material didático de inglês claro, correto e apropriado ao nível solicitado. As traduções devem ser em português brasileiro." }]
      },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.75,
        maxOutputTokens: 3000,
        responseMimeType: "application/json",
        responseJsonSchema: tirinhaJsonSchema
      }
    });

    let response: Response | undefined;
    let activeModel = models[0];
    for (const model of models) {
      activeModel = model;
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: requestBody,
          signal: AbortSignal.timeout(45000)
        }
      );

      // Se o modelo principal estiver indisponível, tenta automaticamente o modelo leve.
      if (response.ok || ![500, 502, 503, 504].includes(response.status)) break;
      console.warn(`Gemini model ${model} returned ${response.status}; trying fallback if available.`);
    }

    if (!response) {
      return NextResponse.json(
        { error: "Não foi possível conectar ao serviço de IA. Tente novamente." },
        { status: 502 }
      );
    }

    if (!response.ok) {
      const errorBody = await response.text();
      console.error(`Gemini API error (${activeModel}):`, response.status, errorBody.slice(0, 1200));
      if (response.status === 429) {
        const wait = getQuotaWait(errorBody);
        return NextResponse.json(
          {
            error: "A cota ou o limite temporário do Gemini foi atingido.",
            code: "GEMINI_QUOTA_EXHAUSTED",
            retryAt: wait.retryAt,
            retryIsEstimate: wait.estimated
          },
          { status: 429 }
        );
      }
      if (response.status === 400 || response.status === 403) {
        return NextResponse.json(
          { error: "A chave ou o projeto do Gemini não está autorizado para este modelo. Confira sua chave no Google AI Studio." },
          { status: response.status }
        );
      }
      return NextResponse.json(
        { error: "O serviço Gemini está temporariamente indisponível. Tente novamente em instantes." },
        { status: 502 }
      );
    }

    const data = await response.json();
    const outputText = data.candidates?.[0]?.content?.parts
      ?.map((part: { text?: string }) => part.text ?? "")
      .join("")
      .trim();

    if (!outputText) {
      return NextResponse.json(
        { error: "O Gemini não retornou uma tirinha. Tente novamente." },
        { status: 502 }
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(outputText);
    } catch {
      console.error("Gemini retornou conteúdo que não pôde ser interpretado como JSON.");
      return NextResponse.json(
        { error: "Não foi possível interpretar a resposta da IA. Tente novamente." },
        { status: 502 }
      );
    }

    const validated = tirinhaSchema.safeParse(json);
    if (!validated.success) {
      console.error("Formato inesperado do Gemini:", validated.error.flatten());
      return NextResponse.json(
        { error: "A IA retornou uma tirinha fora do formato esperado. Tente novamente." },
        { status: 502 }
      );
    }

    const recurringSet = new Set(palavrasRecorrentes.map((word) => word.toLowerCase()));
    const normalized = {
      ...validated.data,
      cenario,
      nivel,
      quadros: validated.data.quadros
        .sort((a, b) => a.numero - b.numero)
        .map((quadro, index) => ({
          ...quadro,
          numero: index + 1,
          palavras: quadro.palavras.map((word) => {
            const clean = word.texto.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/gi, "");
            return { ...word, repetida: recurringSet.has(clean) };
          })
        }))
    };

    return NextResponse.json(normalized);
  } catch (error) {
    console.error("Erro ao gerar tirinha com Gemini:", error);
    return NextResponse.json(
      { error: "Ocorreu um erro ao gerar a tirinha. Verifique sua conexão e tente novamente." },
      { status: 500 }
    );
  }
}
