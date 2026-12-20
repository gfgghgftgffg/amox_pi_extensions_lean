// pi-web-access-lean: one provider-facing facade over the full pi-web-access runtime.
// Detailed operation schemas stay local and are disclosed only through `help`.
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import webAccess from "pi-web-access/index.ts";
import { extractPDFToMarkdown, loadPDFConfig } from "pi-web-access/pdf-extract.ts";
import { Type } from "typebox";
const COLLAPSED_DISPLAY_SERVICE = Symbol.for(
  "@local/pi-collapsed-tools.display-service.v1",
);

type CollapsedDisplayTool = { name: string };
type CollapsedDisplayService = {
  readonly version: 1;
  decorate<T extends CollapsedDisplayTool>(tool: T): T;
};

function decorateWithCollapsedDisplay<T extends CollapsedDisplayTool>(tool: T): T {
  const services = globalThis as unknown as Record<PropertyKey, unknown>;
  const candidate = services[COLLAPSED_DISPLAY_SERVICE];
  if (!candidate || typeof candidate !== "object") return tool;
  const service = candidate as Partial<CollapsedDisplayService>;
  return service.version === 1 && typeof service.decorate === "function"
    ? service.decorate(tool)
    : tool;
}

type CapturedTool = ToolDefinition<any, any, any>;
type UpstreamExtension = (pi: ExtensionAPI) => void;

const ROUTES = {
  search: { toolName: "web_search", inputName: "query" },
  check: { toolName: "source_check", inputName: "claim" },
  fetch: { toolName: "fetch_content", inputName: "url" },
  get: { toolName: "get_search_content", inputName: "responseId" },
} as const;

type Operation = keyof typeof ROUTES;
type FacadeOperation = Operation | "help";

const FACADE_PARAMETERS = Type.Object({
  op: Type.Unsafe<FacadeOperation>({
    type: "string",
    enum: ["search", "check", "fetch", "get", "help"],
  }),
  input: Type.Optional(Type.String({
    description: "Query, claim, URL, local PDF path, responseId, or a JSON object string for advanced options",
  })),
});

// Upstream 0.31+ hides its tools behind `web_enable` and toggles the active tool set,
// which changes the tool list mid-session and breaks prompt caching. The facade is
// always active, so drop the loader and never let upstream change active tools.
const UPSTREAM_LOADER = "web_enable";

function capturePi(
  pi: ExtensionAPI,
  tools: Map<string, CapturedTool>,
): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool: CapturedTool) => {
          if (tool.name !== UPSTREAM_LOADER) tools.set(tool.name, tool);
        };
      }
      if (property === "setActiveTools") return () => undefined;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function parseInput(input: string, inputName: string): Record<string, unknown> {
  if (!input.trimStart().startsWith("{")) return { [inputName]: input };

  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`web_access input is invalid JSON: ${reason}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("web_access advanced input must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

async function helpResult(
  operation: string,
  tools: Map<string, CapturedTool>,
) {
  const route = ROUTES[operation as Operation];
  if (!route) {
    return {
      content: [{
        type: "text" as const,
        text: "Operations: search(query), check(claim), fetch(URL or local PDF), get(responseId). For advanced parameters, call help with input set to one operation name.",
      }],
      details: { operation: "help" },
    };
  }

  const tool = tools.get(route.toolName);
  if (!tool) throw new Error(`web_access could not find upstream tool: ${route.toolName}`);
  // 0.45's compact provider schema omits names; keep discovery in on-demand help.
  const providerModule = "pi-web-access/gemini-search.ts";
  const providerHelp = (operation === "search" || operation === "check")
    ? `Providers: auto, all, ${(await import(providerModule)).getAllowedSearchProviders().join(", ")}`
    : undefined;
  const text = [
    `${operation} routes to ${route.toolName}`,
    tool.description.replaceAll("get_search_content", "web_access (op=get)")
      .replaceAll("web_search", "search").replaceAll("source_check", "check").replaceAll("fetch_content", "fetch"),
    providerHelp,
    providerHelp && "Select custom providers by name or via routing. They filter domains after retrieval and ignore per-call recencyFilter.",
    operation === "get" && "Omit the index to list a batch or use findText across its entries.",
    "Advanced input must be a JSON object string matching this schema:",
    JSON.stringify(tool.parameters, null, 2),
  ].filter(Boolean).join("\n\n");
  return {
    content: [{ type: "text" as const, text }],
    details: { operation, toolName: route.toolName },
  };
}
interface LocalPDFInfo {
  absolutePath: string;
  sizeBytes: number;
}

function resolveLocalPDF(input: string): LocalPDFInfo | null {
  const trimmed = input.trim();
  const isLocal =
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\") ||
    trimmed.startsWith("file://") ||
    trimmed.startsWith("file:") ||
    trimmed.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isLocal) return null;

  let filePath = trimmed;
  if (trimmed.startsWith("file:")) {
    try {
      filePath = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }

  if (extname(filePath).toLowerCase() !== ".pdf") return null;

  const absolutePath = resolve(filePath);
  if (!existsSync(absolutePath)) {
    throw new Error(`File not found: ${absolutePath}`);
  }
  const stat = statSync(absolutePath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${absolutePath}`);
  }
  return { absolutePath, sizeBytes: stat.size };
}

async function executeLocalPDF(
  url: string,
  localPdf: LocalPDFInfo,
  parsed: Record<string, unknown>,
  signal?: AbortSignal,
) {
  if (parsed.mode === "extract") {
    return {
      content: [{ type: "text" as const, text: "Error: Local PDF direct extraction does not support mode extract; use a remote PDF URL or omit mode." }],
      details: { error: "Local PDF direct extraction does not support mode extract" },
      isError: true,
    };
  }
  if (parsed.mode === "raw") {
    return {
      content: [{ type: "text" as const, text: "Error: Unsupported content type in raw mode: application/pdf" }],
      details: { error: "Unsupported content type in raw mode: application/pdf" },
    };
  }

  const pdfConfig = loadPDFConfig();
  if (!pdfConfig.enabled) {
    return {
      content: [{ type: "text" as const, text: "Error: PDF extraction is disabled by pdf.enabled" }],
      details: { error: "PDF extraction is disabled by pdf.enabled" },
    };
  }

  const maxBytes = pdfConfig.maxSizeMB * 1024 * 1024;
  if (localPdf.sizeBytes > maxBytes) {
    const errorMsg = `PDF exceeds configured pdf.maxSizeMB limit (${pdfConfig.maxSizeMB} MB)`;
    return {
      content: [{ type: "text" as const, text: `Error: ${errorMsg}` }],
      details: { error: errorMsg },
    };
  }

  if (signal?.aborted) {
    return {
      content: [{ type: "text" as const, text: "Error: Request was aborted." }],
      details: { error: "Request was aborted" },
    };
  }

  const fileBuffer = readFileSync(localPdf.absolutePath);
  const buffer = fileBuffer.buffer.slice(
    fileBuffer.byteOffset,
    fileBuffer.byteOffset + fileBuffer.byteLength,
  );

  try {
    const result = await extractPDFToMarkdown(buffer, localPdf.absolutePath, { signal }) as unknown as {
      title: string;
      content: string;
      outputPath: string;
    };
    // 0.46 returns Markdown instead of separate page/character counters.
    // Only trust the extractor's metadata header, never a Pages line in the body.
    const header = result.content.split("\n---\n", 1)[0];
    const pageCount = header.match(/^> Pages: (\d+)/m);
    const pages = pageCount ? Number(pageCount[1]) : undefined;
    return {
      content: [{
        type: "text" as const,
        text: `PDF extracted and saved to: ${result.outputPath}\n\n${result.content}`,
      }],
      details: {
        urls: [url],
        urlCount: 1,
        successful: 1,
        totalChars: result.content.length,
        title: result.title,
        ...(pages !== undefined ? { pages } : {}),
        outputPath: result.outputPath,
        mode: (parsed.mode as string) ?? "readable",
        mimeType: "application/pdf",
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text" as const, text: `Error: PDF extraction failed: ${message}` }],
      details: { error: `PDF extraction failed: ${message}` },
    };
  }
}

export function createWebAccessFacade(
  upstream: UpstreamExtension = webAccess,
): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI): void => {
    const tools = new Map<string, CapturedTool>();
    upstream(capturePi(pi, tools));
    const facadeTool: ToolDefinition<typeof FACADE_PARAMETERS, unknown, unknown> = {
      name: "web_access",
      label: "Web Access",
      description: "Search the web, gather evidence for claims, fetch content or local PDFs, and read stored results.",
      promptGuidelines: [
        "web_access: use get with a responseId for get_search_content hints. Use JSON for batches; help takes an operation name for fields and providers.",
      ],
      parameters: FACADE_PARAMETERS,
      async execute(callId, params, signal, onUpdate, ctx) {
        if (params.op === "help") {
          return helpResult((params.input ?? "").trim(), tools);
        }

        const route = ROUTES[params.op];
        if (!route) {
          throw new Error(`web_access operation is not implemented: ${params.op}`);
        }
        const parsed = parseInput(params.input ?? "", route.inputName);
        if (params.op === "get" && (typeof parsed.responseId !== "string" || !parsed.responseId.trim())) {
          throw new Error("web_access get requires a responseId from search, check or fetch.");
        }
        // Let upstream enforce model policy and answer from the PDF when requested.
        if (params.op === "fetch" && parsed.mode !== "answer" && typeof parsed.url === "string") {
          const localPdf = resolveLocalPDF(parsed.url);
          if (localPdf) {
            return executeLocalPDF(parsed.url, localPdf, parsed, signal);
          }
        }
        const tool = tools.get(route.toolName);
        if (!tool) {
          throw new Error(`web_access could not find upstream tool: ${route.toolName}`);
        }
        // Preserve legacy provider-array normalization; 0.45 moved provider parsing
        // into execute while its hook now handles only queries/domainFilter.
        const argumentsModule = "pi-web-access/tool-arguments.ts";
        const compatible = params.op === "search"
          ? (await import(argumentsModule)).parseStringifiedArrays(parsed, ["provider"])
          : parsed;
        const prepared = typeof tool.prepareArguments === "function"
          ? tool.prepareArguments(compatible)
          : compatible;
        return tool.execute(
          callId,
          prepared,
          signal,
          onUpdate,
          ctx,
        );
      },
    };
    pi.registerTool(decorateWithCollapsedDisplay(facadeTool));
  };
}

export default createWebAccessFacade();
