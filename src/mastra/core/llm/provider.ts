import { createOpenAI, openai } from "@ai-sdk/openai";
import dns from "node:dns";
import path from "path";
import { Resolver } from "node:dns/promises";
import { Agent, fetch as undiciFetch } from "undici";
import { EmbeddingModel, FlagEmbedding } from "fastembed";


// Define the AI SDK compliant embedder interface directly
export interface MastraEmbedder {
  specificationVersion: "v1";
  provider: string;
  modelId: string;
  maxEmbeddingsPerCall: number;
  supportsParallelCalls: boolean;
  doEmbed(params: {
    values: string[];
    abortSignal?: AbortSignal;
    headers?: Record<string, string | undefined>;
  }): Promise<{ embeddings: number[][] }>;
}


// Resolve local directory for pre-downloaded ONNX models
const modelCacheDir = path.resolve(process.cwd(), "./models/fastembed");


// Singleton promise — ensures FlagEmbedding initializes only once
let embeddingModelPromise: Promise<FlagEmbedding> | null = null;


const apiVersion =
  process.env.AZURE_OPENAI_API_VERSION?.trim() || "2024-08-01-preview";

const resourceName =
  process.env.AZURE_RESOURCE_NAME ||
  process.env.AZURE_OPENAI_ENDPOINT?.match(/https?:\/\/([^.]+)\.openai\.azure\.com/)?.[1];

const azureConfigured = !!resourceName && !!process.env.AZURE_OPENAI_API_KEY;
const azureDnsFallbackEnabled =
  (process.env.AZURE_DNS_FALLBACK_ENABLED || "true").trim().toLowerCase() !== "false";
const azureDnsServers = (process.env.AZURE_DNS_SERVERS || "8.8.8.8,1.1.1.1")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const azureFetchRetries = Number(process.env.AZURE_FETCH_RETRIES || "2");
const azureRequestTimeoutMs = Number(process.env.AZURE_REQUEST_TIMEOUT_MS || "60000");

const retriableNetworkCodes = new Set([
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
]);

const azureDnsResolver = new Resolver();
if (azureDnsFallbackEnabled && azureDnsServers.length > 0) {
  azureDnsResolver.setServers(azureDnsServers);
}


const providers = new Map<string, ReturnType<typeof createOpenAI>>();

function createAzureDispatcher(targetHost: string) {
  const lookupWithFallback = (
    hostname: string,
    options: dns.LookupOptions,
    callback: (...args: any[]) => void,
  ) => {
    const callbackWithAddress = (address: string, family: number) => {
      if ((options as any)?.all) {
        callback(null, [{ address, family }]);
      } else {
        callback(null, address, family);
      }
    };

    const lookupOptions: dns.LookupOneOptions = {
      family: options?.family as 0 | 4 | 6 | undefined,
      hints: options?.hints,
      verbatim: options?.verbatim,
      all: false,
    };

    dns.lookup(hostname, lookupOptions, async (systemError, address, family) => {
      if (!systemError) {
        if (!address || typeof address !== "string") {
          callback(new Error(`Invalid DNS lookup result for ${hostname}`));
          return;
        }

        callbackWithAddress(address, family || 4);
        return;
      }

      const errorCode = (systemError as any)?.code;
      if (!azureDnsFallbackEnabled || !retriableNetworkCodes.has(errorCode)) {
        callback(systemError);
        return;
      }

      try {
        const ipv4 = await azureDnsResolver.resolve4(hostname);
        if (ipv4?.[0]) {
          console.warn(`[LLM] DNS fallback resolver used for ${hostname} -> ${ipv4[0]}`);
          callbackWithAddress(ipv4[0], 4);
          return;
        }
      } catch {
        // Try ipv6 next.
      }

      try {
        const ipv6 = await azureDnsResolver.resolve6(hostname);
        if (ipv6?.[0]) {
          console.warn(`[LLM] DNS fallback resolver used for ${hostname} -> ${ipv6[0]}`);
          callbackWithAddress(ipv6[0], 6);
          return;
        }
      } catch {
        // Return the original system resolver error if fallback cannot resolve.
      }

      callback(systemError);
    });
  };

  return new Agent({
    connect: {
      servername: targetHost,
      lookup: lookupWithFallback as any,
    },
  });
}

function isRetriableNetworkError(error: any) {
  const code = error?.cause?.code || error?.code;
  return retriableNetworkCodes.has(code);
}

function getAzureProvider(deployment: string): ReturnType<typeof createOpenAI> {
  if (providers.has(deployment)) {
    return providers.get(deployment)!;
  }

  const baseURL =
    `https://${resourceName}.openai.azure.com/openai/deployments/${deployment}`;

  const provider = createOpenAI({
    baseURL,
    apiKey: process.env.AZURE_OPENAI_API_KEY!,
    async fetch(url, init) {
      const u = new URL(
        typeof url === "string"
          ? url
          : url instanceof URL
          ? url.href
          : (url as Request).url
      );

      u.searchParams.set("api-version", apiVersion);

      const dispatcher = createAzureDispatcher(u.hostname);
      let attempt = 0;
      let lastError: any = null;

      while (attempt <= Math.max(0, azureFetchRetries)) {
        try {
          const effectiveSignal =
            (init as any)?.signal || AbortSignal.timeout(Math.max(1000, azureRequestTimeoutMs));

          return (await undiciFetch(u.toString(), {
            ...(init as any),
            dispatcher,
            signal: effectiveSignal,
          })) as any;

        } catch (error: any) {
          lastError = error;
          if (!isRetriableNetworkError(error) || attempt >= Math.max(0, azureFetchRetries)) {
            break;
          }

          const backoffMs = 250 * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          attempt += 1;
        }
      }

      throw lastError;
    },
  });

  providers.set(deployment, provider);

  return provider;
}


function getGroqProvider() {
  if (providers.has("groq")) {
    return providers.get("groq")!;
  }

  const provider = createOpenAI({
    baseURL: "https://api.groq.com/openai/v1",
    apiKey: process.env.GROQ_API_KEY!,
  });

  providers.set("groq", provider);

  return provider;
}


// export function getChatModel(modelName = process.env.OPENAI_MODEL || "gpt-4o-mini") {
//   if (azureConfigured) {
//     const deployment = process.env.AZURE_OPENAI_DEPLOYMENT || process.env.AZURE_DEPLOYMENT_NAME || modelName;
//     console.log(`\n\nUsing Azure OpenAI (deployment path) — resource: ${resourceName}, deployment: ${deployment}, api-version: ${apiVersion}`);
//     return getAzureProvider(deployment).chat(deployment);
//   }

//   console.log(`\n\nUsing OpenAI provider with model: ${modelName}`);
//   return openai(modelName);
// }



export function getChatModel(
  modelName = process.env.OPENAI_MODEL || "gpt-4o-mini"
) {
  const provider = process.env.LLM_PROVIDER?.toLowerCase() || "azure";

  if (provider === "azure") {
    if (!azureConfigured) {
      throw new Error(
        "LLM_PROVIDER=azure but Azure OpenAI is not configured."
      );
    }

    const deployment =
      process.env.AZURE_OPENAI_DEPLOYMENT ||
      process.env.AZURE_DEPLOYMENT_NAME ||
      modelName;

    console.log(
      `Using Azure OpenAI — resource: ${resourceName}, deployment: ${deployment}, api-version: ${apiVersion}`
    );

    return getAzureProvider(deployment).chat(deployment);
  }

  if (provider === "groq") {
    const groqModel =
      process.env.GROQ_MODEL || "llama-3.1-8b-instant";

    console.log(`Using Groq — model: ${groqModel}`);

    return getGroqProvider().chat(groqModel);
  }

  throw new Error(
    `Unsupported LLM_PROVIDER: ${process.env.LLM_PROVIDER}`
  );
}



export async function runAzureConnectivityPrecheck() {
  if (!azureConfigured) {
    return {
      enabled: false,
      ok: false,
      message: "Azure OpenAI is not configured in environment variables.",
    };
  }

  const deployment = process.env.AZURE_OPENAI_DEPLOYMENT || process.env.AZURE_DEPLOYMENT_NAME || "gpt-4o-mini";
  const url = `https://${resourceName}.openai.azure.com/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;

  try {
    const response = await undiciFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "api-key": process.env.AZURE_OPENAI_API_KEY!,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Reply with OK I am working now only." }],
        max_completion_tokens: 8,
        temperature: 0,
      }),
      dispatcher: createAzureDispatcher(`${resourceName}.openai.azure.com`),
      signal: AbortSignal.timeout(Math.max(1000, azureRequestTimeoutMs)),
    });

    const rawBody = await response.text();

    if (!response.ok) {
      return {
        enabled: true,
        ok: false,
        status: response.status,
        message: `Azure precheck failed with status ${response.status}`,
        details: rawBody.slice(0, 400),
      };
    }

    return {
      enabled: true,
      ok: true,
      status: response.status,
      message: "Azure precheck succeeded.",
    };
  } catch (error: any) {
    return {
      enabled: true,
      ok: false,
      message: "Azure precheck failed with network error.",
      code: error?.cause?.code || error?.code,
      details: error?.cause?.message || error?.message || String(error),
    };
  }
}





/**
 * Returns the initialized FastEmbed FlagEmbedding instance.
 */
export async function getEmbeddingModel(): Promise<FlagEmbedding> {
  if (!embeddingModelPromise) {
    embeddingModelPromise = FlagEmbedding.init({
      model: EmbeddingModel.BGEBaseENV15,
      cacheDir: modelCacheDir,
      showDownloadProgress: true,
    });
  }
  return embeddingModelPromise;
}





/**
 * Returns a Mastra-compatible embedder adapter using FlagEmbedding.
 */
export async function getMastraEmbedder(): Promise<MastraEmbedder> {
  const flagEmbedding = await getEmbeddingModel();
  return {
    specificationVersion: "v1",
    provider: "fastembed",
    modelId: "bge-base-en-v1.5",
    maxEmbeddingsPerCall: 256,
    supportsParallelCalls: true,
    async doEmbed({ values }: { values: string[] }) {
      const embeddings: number[][] = [];
      for await (const batch of flagEmbedding.passageEmbed(values, 50)) {
        embeddings.push(...batch);
      }
      return { embeddings };
    },
  } as MastraEmbedder;
}



/**
 * Pre-warms the FastEmbed ONNX model so the first real upload
 * does not pay the cold-start penalty (model download + load).
 */

export async function warmUpEmbeddingModel() {
  try {
    console.log(`[RAG] Warming up FastEmbed model using directory: ${modelCacheDir}...`);
    const model = await getEmbeddingModel();
    await model.queryEmbed("warm up");
    console.log("[RAG] FastEmbed model ready.");
  } catch (e) {
    console.warn("[RAG] Embedding warm-up failed (non-fatal):", e);
  }
}
