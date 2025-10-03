// src/services/chart.ts
import { ChartJSNodeCanvas } from "chartjs-node-canvas";
import { llm } from "./llm";
import json5 from 'json5';

export type ChartArgs = {
  prompt: string;
  type?: "bar" | "line" | "pie" | "doughnut";
  width?: number;
  height?: number;
  output?: "png" | "json";
};

// Remove JS functions, trailing commas, and sanitize LLM JSON
function sanitizeLLMJson(str: string): string {
  let s = str.replace(/```json|```/g, "").trim();
  
  // Remove all function declarations and arrow functions
  s = s.replace(/([a-zA-Z_$][\w$]*)\s*:\s*function\s*\([^)]*\)\s*\{[^}]*\},?/gs, '');
  s = s.replace(/([a-zA-Z_$][\w$]*)\s*:\s*\([^)]*\)\s*=>\s*\{[^}]*\},?/gs, '');
  
  // Explicitly remove tooltip.callbacks object
  s = s.replace(/"callbacks"\s*:\s*\{[^}]*\},?/gs, '"callbacks": {}');
  
  // Remove trailing commas in objects and arrays
  s = s.replace(/,(\s*[\}\]])/g, '$1');
  s = s.replace(/([\[{])\s*,\s*([\]}])/g, '$1$2');
  
  // Remove trailing commas after functions
  s = s.replace(/(\bfunction\b[^}]*})\s*,\s*([\]}])/gs, '$1$2');
  
  // Fix unescaped quotes
  s = s.replace(/([^\\])"/g, '$1\\"');
  
  // Remove control characters and non-printable characters
  s = s.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
  
  // Fix unicode issues
  s = s.replace(/[^\x20-\x7F]/g, '');
  
  return s;
}

function safeParseLLMJson(str: string): any | null {
  console.log("Raw LLM response (before sanitization):", str);
  try {
    const cleaned = sanitizeLLMJson(str);
    console.log("Sanitized JSON:", cleaned);
    return JSON.parse(cleaned);
  } catch (initialError) {
    console.error("❌ Initial JSON parse failed:", initialError);
    console.log("Raw LLM response:", str);
    
    try {
      // Use the imported json5 module directly
      return json5.parse(str);
    } catch (json5Error) {
      console.error("❌ JSON5 parse failed:", json5Error);
      
      try {
        // Try to extract JSON from within markdown code blocks
        const jsonMatch = str.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          console.log("Extracted JSON:", jsonMatch[0]);
          return JSON.parse(jsonMatch[0]);
        }
      } catch (extractError) {
        console.error("❌ Extracted JSON parse failed:", extractError);
      }
    }
    
    return null;
  }
}

export async function buildChart(args: ChartArgs) {
  const { prompt, type = "bar", width = 900, height = 500, output } = args;
  let config: any = null;

  try {
    const llmResponse = await llm.ask({ prompt });
    config = safeParseLLMJson(llmResponse);

    if (!config) {
      // fallback if parsing fails
      config = {
        type: type || "bar",
        data: {
          labels: ["No Data"],
          datasets: [{ label: "Chart Generation Failed", data: [0], backgroundColor: "rgba(255, 99, 132, 0.5)" }]
        },
        options: {
          responsive: false,
          plugins: { title: { display: true, text: "Chart Generation Failed" } }
        }
      };
    }

    // Override chart type if provided
    config.type = type;

    // Ensure no functions remain in Chart.js spec
    if (config.options?.plugins?.tooltip?.callbacks) {
      config.options.plugins.tooltip.callbacks = {};
    }

  } catch (err) {
    console.error("❌ Error building chart:", err);
    config = {
      type: type || "bar",
      data: {
        labels: ["No Data"],
        datasets: [{ label: "Chart Generation Failed", data: [0], backgroundColor: "rgba(255, 99, 132, 0.5)" }]
      },
      options: {
        responsive: false,
        plugins: { title: { display: true, text: "Chart Generation Failed" } }
      }
    };
  }

  if (output === "json") return { chart: { spec: config, width, height } };

  const chartJSNodeCanvas = new ChartJSNodeCanvas({ width, height, backgroundColour: "white" });
  const imageBuffer = await chartJSNodeCanvas.renderToBuffer(config);
  const base64 = imageBuffer.toString("base64");
  return { imagePngBase64: base64, chart: { spec: config, width, height } };
}