import type {
  ExecutionContext,
  ExportedHandler,
} from "@cloudflare/workers-types";

interface Env {
  CODA_API_TOKEN: string;
  // Only for local testing against stand-ins for Coda.
  CODA_API_BASE?: string;
  CODA_BLOB_ORIGIN?: string;
}

const DEFAULT_CODA_API_BASE = "https://coda.io/apis/v1";
const CODA_BLOB_ORIGIN = "https://coda.io/blobs";

// Coda used to serve uploaded images from public, permanent codahosted.io
// links (often resized through codaio.imgix.net). Both now fail: images live at
// coda.io/blobs/<same path> and only load with a short-lived (~15 minute),
// per-doc `t` token that the API hands out on rich image values.
//
// /blobs/<same path> on this worker is a stable replacement: it finds a fresh
// token for the doc and streams the image from Coda, so an old link keeps
// working by swapping its host.
const BLOB_PATH = /^\/blobs\/docs\/([^/]+)\/blobs\/(bl-[^/]+)\/([0-9a-f]+)\/?$/;
const OLD_IMAGE_URL =
  /https:\/\/(codahosted\.io|codaio\.imgix\.net)\/(docs\/[^/"\s]+\/blobs\/bl-[^/"\s]+\/[0-9a-f]+)(\?[^"\s]*)?/g;
// The token is `<base64url payload>.<signature>`; the payload names the doc
// and the expiry, not the blob.
const BLOB_TOKEN = /[?&]t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/;

// Hashes in blob paths are content-addressed, so the bytes never change.
const IMAGE_CACHE_SECONDS = 60 * 60 * 24 * 30;
const TOKEN_MARGIN_SECONDS = 60;

const tokenMemo = new Map<string, { token: string; exp: number }>();

function tokenExpiry(token: string): number {
  try {
    const payload = token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
    return Number(JSON.parse(atob(payload)).exp) || 0;
  } catch {
    return 0;
  }
}

async function findDocBlobToken(
  docId: string,
  env: Env
): Promise<string | undefined> {
  const now = Date.now() / 1000;
  const memo = tokenMemo.get(docId);
  if (memo && memo.exp - TOKEN_MARGIN_SECONDS > now) {
    return memo.token;
  }

  const apiBase = env.CODA_API_BASE || DEFAULT_CODA_API_BASE;
  const headers = { Authorization: `Bearer ${env.CODA_API_TOKEN}` };
  const tablesResp = await fetch(
    `${apiBase}/docs/${docId}/tables?tableTypes=table&limit=100`,
    { headers }
  );
  if (!tablesResp.ok) {
    return undefined;
  }
  const tables = ((await tablesResp.json()) as any)?.items ?? [];

  // Any image value in the doc carries a token that is valid for every blob in
  // that doc, so the first one found is enough.
  for (const table of tables) {
    const rowsResp = await fetch(
      withQueryParams(`${apiBase}/docs/${docId}/tables/${table.id}/rows`, {
        valueFormat: "rich",
        limit: 50,
      }),
      { headers }
    );
    if (!rowsResp.ok) {
      continue;
    }
    const match = (await rowsResp.text()).match(BLOB_TOKEN);
    if (match) {
      const token = match[1];
      tokenMemo.set(docId, { token, exp: tokenExpiry(token) });
      return token;
    }
  }
  return undefined;
}

async function serveBlob(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  [, docId, blobId, hash]: RegExpMatchArray
): Promise<Response> {
  const cache = (caches as any).default as Cache;
  const requestUrl = new URL(request.url);
  const resize = imageOptions(requestUrl.searchParams);
  const cacheKeyUrl = new URL(requestUrl.origin + requestUrl.pathname);
  if (resize) {
    for (const key of ["w", "h", "fit", "q"]) {
      const value = requestUrl.searchParams.get(key);
      if (value) cacheKeyUrl.searchParams.set(key, value);
    }
  }
  const cacheKey = new Request(cacheKeyUrl.toString());
  const cached = await cache.match(cacheKey);
  if (cached) {
    return cached;
  }

  const token = await findDocBlobToken(docId, env);
  if (!token) {
    return error("Could not get access to images in this doc.", 404);
  }
  const blobOrigin = env.CODA_BLOB_ORIGIN || CODA_BLOB_ORIGIN;
  const fetchOptions = resize ? { cf: { image: resize } } : {};
  let upstream = await fetch(
    `${blobOrigin}/docs/${docId}/blobs/${blobId}/${hash}?t=${token}`,
    fetchOptions as RequestInit
  );
  if (upstream.status === 403) {
    // The token may have been revoked early; look for a new one once.
    tokenMemo.delete(docId);
    const retryToken = await findDocBlobToken(docId, env);
    if (retryToken) {
      upstream = await fetch(
        `${blobOrigin}/docs/${docId}/blobs/${blobId}/${hash}?t=${retryToken}`,
        fetchOptions as RequestInit
      );
    }
  }
  if (!upstream.ok && resize) {
    // Resizing can fail (for example past the monthly free transformations),
    // so fall back to the original image rather than a broken one.
    upstream = await fetch(
      `${blobOrigin}/docs/${docId}/blobs/${blobId}/${hash}?t=${
        (await findDocBlobToken(docId, env)) ?? token
      }`
    );
  }
  if (!upstream.ok) {
    return error("Image not found.", upstream.status === 403 ? 404 : upstream.status);
  }

  const response = new Response(upstream.body, {
    headers: {
      "Content-Type":
        upstream.headers.get("Content-Type") || "application/octet-stream",
      "Cache-Control": `public, max-age=${IMAGE_CACHE_SECONDS}, immutable`,
      "Access-Control-Allow-Origin": "*",
    },
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

function rewriteImageUrls(json: string, origin: string): string {
  return json.replace(OLD_IMAGE_URL, (_, host, path, query = "") => {
    // codahosted.io queries only carry Coda's short-lived token; imgix ones
    // carry resize options, which /blobs understands.
    const keep = host === "codaio.imgix.net" ? query : "";
    return `${origin}/blobs/${path}${keep}`;
  });
}

// Resize options in the style imgix used (w, h, fit, q, auto=format), so old
// imgix links keep their sizes. Cloudflare only applies them when this worker
// runs on a custom domain with Image Transformations turned on; elsewhere the
// original image comes back.
function imageOptions(search: URLSearchParams): Record<string, unknown> | undefined {
  const width = Number(search.get("w")) || undefined;
  const height = Number(search.get("h")) || undefined;
  if (!width && !height) {
    return undefined;
  }
  const fit = search.get("fit");
  return {
    width,
    height,
    fit: fit === "crop" ? "cover" : fit === "fill" ? "pad" : "scale-down",
    quality: Number(search.get("q")) || 80,
    format: "auto",
  };
}

function withQueryParams(url: string, params: Record<string, any>) {
  const urlObj = new URL(url);
  Object.entries(params).forEach(([key, value]) =>
    urlObj.searchParams.set(key, value)
  );
  return urlObj.toString();
}

function deriveParamsFromSearch(search: string) {
  const params = new URLSearchParams(search);
  const result: Record<string, string> = {};
  for (const [key, value] of params.entries()) {
    result[key] = value;
  }
  return result;
}

const handler: ExportedHandler = {
  async fetch(request, env: Env, ctx: ExecutionContext) {
    const CodaApiToken = env.CODA_API_TOKEN;
    const method = request.method;
    const url = new URL(request.url);
    const responseHeaders = {
      "Content-Type": "application/json",
      "Cache-Control": `s-maxage=30`,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers":
        "Origin, X-Requested-With, Content-Type, Accept",
    };

    if (method === "GET") {
      const blobMatch = url.pathname.match(BLOB_PATH);
      if (blobMatch) {
        return serveBlob(request as unknown as Request, env, ctx, blobMatch);
      }

      let [docId, gridId] = url.pathname
        .slice(1)
        .split("/")
        .filter((x) => x);

      const params = url.search ? deriveParamsFromSearch(url.search) : {};

      if (url.pathname === "/" || !docId) {
        return error(
          "Please provide a doc ID and grid ID in the url path. See https://github.com/spencerc99/opencoda#readme for more info."
        );
      }

      if (gridId?.indexOf("grid-") === -1 && gridId?.indexOf("table-") === -1) {
        return error(
          "Invalid grid ID. Should be in the format of 'grid-123abc' or 'table-123abc'"
        );
      }

      const results = [];
      let nextPageToken = undefined;
      do {
        const resp = await fetch(
          withQueryParams(
            `${env.CODA_API_BASE || DEFAULT_CODA_API_BASE}/docs/${docId}/tables/${gridId}/rows`,
            {
              useColumnNames: true,
              valueFormat: "simpleWithArrays",
              sortBy: "natural",
              ...params,
            }
          ),
          {
            headers: {
              Authorization: `Bearer ${CodaApiToken}`,
            },
          }
        );
        const respBody = await resp.json();
        if (!respBody?.items) {
          return error(
            `Error with fetching: ${JSON.stringify(respBody, null, 2)}`
          );
        }
        const dataMetadata = respBody.items;
        nextPageToken = respBody.nextPageToken;
        const data = dataMetadata.map((d) => d.values);
        results.push(...data);
      } while (nextPageToken);
      const apiResponse = new Response(
        rewriteImageUrls(JSON.stringify(results), url.origin),
        {
          headers: responseHeaders,
        }
      );
      return apiResponse;
    }

    if (method === "POST") {
      let [docId] = url.pathname
        .slice(1)
        .split("/")
        .filter((x) => x);
      const body = await request.json();
      console.log(body);

      if (url.pathname === "/" || !docId) {
        return error(
          "Please provide a doc ID corresponding to a form. See https://github.com/spencerc99/opencoda#readme for more info."
        );
      }
      if (!body) {
        return error(
          "Please provide your form fields in the request body. See https://github.com/spencerc99/opencoda#readme for more info."
        );
      }

      await fetch(`https://coda.io/form/${docId}/submit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ row: body }),
      });

      return new Response("ok", {
        headers: responseHeaders,
      });
    }
  },
};

const error = (message, status = 400) => {
  return new Response(JSON.stringify({ error: message }), {
    status: status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers":
        "Origin, X-Requested-With, Content-Type, Accept",
    },
  });
};

export default handler;
