// src/routes/query.ts
import { Router } from "express";
import { z } from "zod";
import { embeddings } from "../services/embeddings";
import { vectorStore } from "../services/inMemoryVectorStore";
import { llm } from "../services/llm";
import { buildChart } from "../services/chart";

export const queryRouter = Router();

const QuerySchema = z.object({
  namespace: z.string().optional(),
  prompt: z.string().min(1),
  topK: z.number().int().min(1).max(50).optional().default(5),
  chartRequested: z.boolean().optional(),
  chart: z
    .object({
      type: z.enum(["bar", "line", "pie", "doughnut"]).optional(),
      output: z.enum(["png", "json"]).optional(),
      width: z.number().int().optional(),
      height: z.number().int().optional(),
    })
    .optional(),
});

function shouldChartFromContext(context: string): boolean {
  const nums = context.match(/[-+]?\b\d+(?:\.\d+)?\b/g);
  return (nums?.length ?? 0) >= 2;
}

function promptRequestsChart(prompt: string): boolean {
  return /(chart|graph|plot|visuali[sz]e|visuali[sz]ation|pie|bar|line|doughnut|donut)/i.test(prompt);
}

function inferChartTypeFromPrompt(prompt: string): "bar" | "line" | "pie" | "doughnut" {
  const p = prompt.toLowerCase();
  if (/\b(pie)\b/.test(p)) return "pie";
  if (/\b(doughnut|donut)\b/.test(p)) return "doughnut";
  if (/\b(line|trend)\b/.test(p)) return "line";
  if (/\b(bar|column|compare|comparison)\b/.test(p)) return "bar";
  return "bar";
}

function parseContextToKeyValue(context: string): Record<string, any> {
  const data: Record<string, any> = {};
  const lines = context.split(/\n/g).map(s => s.trim()).filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^(?:--- (.+?) ---|([^:]+):\s*(.*))$/);
    if (match) {
      if (match[2]) {
        const key = match[2].trim().replace(/\s+/g, '_').toLowerCase();
        const value = match[3].trim();
        const numValue = parseFloat(value);
        data[key] = isNaN(numValue) ? value : numValue;
      }
    }
  }
  return data;
}

function buildFallbackSummary(context: string, prompt: string): string {
  const data = parseContextToKeyValue(context);
  const keys = Object.keys(data);
  if (!keys.length) return "I couldn't find any structured data to answer your question.";
  return keys.map(key => `- ${key}: ${data[key]}`).join('\n');
}

function promptDisablesChart(prompt: string): boolean {
  const patterns = [/without\s+graph/, /without\s+chart/, /no\s+chart/, /text\s+only/];
  return patterns.some(re => re.test(prompt.toLowerCase()));
}

function isQCCapabilityRequest(prompt: string): boolean {
  const lower = prompt.toLowerCase();
  return /(cpk|cp)/i.test(lower);
}

queryRouter.post("/", async (req, res) => {
  try {
    const { namespace, prompt, topK, chart, chartRequested } = QuerySchema.parse(req.body);

    const qVec = (await embeddings.embedMany([prompt]))[0];
    const ns = namespace ?? "default";
    const effectiveTopK = Math.min(topK || 20, 50);

    const results = await vectorStore.query({ namespace: ns, embedding: qVec, topK: effectiveTopK });
    const context = results.map(r => r.text).join("\n\n");

    // Original generic LLM analysis prompt
    const genericPrompt = `You are an expert data analyst. Analyze the provided JSON data and answer the user's question with key insights.

--- DATA CONTEXT (JSON) ---
${context}

--- USER'S QUESTION ---
${prompt}

--- INSTRUCTIONS ---
1. Analyze the JSON data to find relevant details.
2. Provide a brief summary of your findings in natural language.
3. Offer key insights and identify trends or anomalies.
4. Format your response using Markdown for readability.
5. Use foreign key relationships if present. Attempt joins before returning separate queries.

--- YOUR ANALYSIS ---`;

    // Additional QC-specific prompt
    const qcPrompt = `You have a dataset with these columns:
- Operation ID
- QC Machine ID
- Inspection Parameter ID
- Measurement Value
- LSL (Lower Spec Limit)
- USL (Upper Spec Limit)
- Timestamp
- Other IDs (ignore these)

--- DATA CONTEXT (JSON) ---
${context}

Please do the following:

1. Filter the dataset for a single Inspection Parameter ID (e.g., "FILL_VOLUME").
2. Group the data by Operation ID and QC Machine ID to define batches.
3. For each batch:
   - Compute mean (μ) = average of Measurement Value
   - Compute standard deviation (σ) = std dev of Measurement Value
   - Compute Cp = (USL - LSL) / (6 * σ)
   - Compute Cpk = min((USL - μ)/(3*σ), (μ - LSL)/(3*σ))
4. Compute overall long-term performance metrics across all measurements for the parameter:
   - Pp = (USL - LSL) / (6 * σ_overall)
   - Ppk = min((USL - μ_overall)/(3*σ_overall), (μ_overall - LSL)/(3*σ_overall))
     where μ_overall and σ_overall are mean and standard deviation of all measurements

--- YOUR ANALYSIS ---`;

    const isQC = isQCCapabilityRequest(prompt);
    const answerPrompt = isQC ? qcPrompt : genericPrompt;

    let answer: string;
    try {
      answer = await llm.ask({ prompt: answerPrompt });
    } catch (e: any) {
      const errorMessage = e?.message?.includes("resource_exhausted")
        ? "Error: The AI service is overloaded. Please try again."
        : `Error from AI service: ${e?.message || "Unknown error"}`;
      answer = `${errorMessage}\n\nHere is a summary of the data I found:\n${buildFallbackSummary(context, prompt)}`;
    }

    let chartMeta: any = null;
    let imagePngBase64: string | null = null;
    const disables = promptDisablesChart(prompt);
    const wantsChart = !disables && (chartRequested || promptRequestsChart(prompt));

    if (wantsChart && shouldChartFromContext(answer)) {
      const cfg = {
        type: chart?.type ?? inferChartTypeFromPrompt(prompt),
        output: chart?.output ?? "png",
        width: chart?.width ?? 900,
        height: chart?.height ?? 500,
      } as const;

      try {
        const chartPrompt = `You are an expert chart-generating AI. Create a Chart.js JSON configuration based on the text summary and user request.

--- USER'S REQUEST ---
${prompt}

--- DATA SUMMARY ---
${answer}

--- INSTRUCTIONS ---
- Create a chart to visualize the data in the summary.
- Respond with ONLY a single valid JSON object using double quotes.
- Do NOT include markdown code blocks (e.g., \`\`\`json or \`\`\`).
- Do NOT include JavaScript functions in the response (e.g., in tooltip.callbacks).
- Use empty objects for callbacks (e.g., "callbacks": {}).`;

        const c = await buildChart({ prompt: chartPrompt, ...cfg });
        chartMeta = c.chart;
        imagePngBase64 = c.imagePngBase64 ?? null;
      } catch (err) {
        console.error("Chart generation failed:", err);
        // leave chartMeta and imagePngBase64 as null
      }
    }

    res.json({ ok: true, answer, chart: chartMeta, imagePngBase64 });
  } catch (err: any) {
    console.error(err);
    res.status(400).json({ ok: false, error: err.message || "Query failed" });
  }
});