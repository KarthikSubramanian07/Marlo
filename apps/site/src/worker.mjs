const PROTOCOLS = ['2025-03-26', '2025-06-18', '2025-11-25'];
const MAX_BODY = 65536;
const SECURITY = {
  'Content-Security-Policy':
    "default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'geolocation=(), camera=(), microphone=()',
};

/** An explicit media range takes precedence over a wildcard, including exclusions. */
export function quality(accept, media) {
  if (!accept) return 1;
  const [type] = media.split('/');
  let specificity = -1;
  let result = 0;
  for (const part of accept.toLowerCase().split(',')) {
    const [range, ...parameters] = part
      .trim()
      .split(';')
      .map((p) => p.trim());
    const score = range === media ? 2 : range === `${type}/*` ? 1 : range === '*/*' ? 0 : -1;
    if (score < 0 || score < specificity) continue;
    const q = parameters.find((p) => p.startsWith('q='));
    const value = q === undefined ? 1 : Number(q.slice(2));
    const bounded = Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0;
    if (score > specificity) result = bounded;
    else result = Math.max(result, bounded);
    specificity = score;
  }
  return result;
}

function prefersMarkdown(accept) {
  const markdown = quality(accept, 'text/markdown');
  const html = quality(accept, 'text/html');
  const explicit = (media) =>
    (accept ?? '')
      .toLowerCase()
      .split(',')
      .some((part) => part.trim().split(';')[0] === media);
  return (
    markdown > html ||
    (markdown > 0 && markdown === html && explicit('text/markdown') && !explicit('text/html'))
  );
}

async function readJson(request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY) return { tooLarge: true };
  if (!request.body) return { invalid: true };
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY) {
        await reader.cancel();
        return { tooLarge: true };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
  } catch {
    return { invalid: true };
  } finally {
    reader.releaseLock();
  }
}

/**
 * The page fetch behind the playground's address box: /try/fetch?url=...
 *
 * Not a scanner. It returns one page's HTML, and the visitor's browser runs the rules. It
 * exists because a browser cannot read another site's HTML itself, and the limits are what
 * keep it from being useful as anything else: same-origin callers only, GET only, public
 * hostnames on default ports only, every redirect re-checked, HTML only, a size cap and a
 * time limit, nothing stored. DECISIONS.md D-015.
 */
const FETCH_LIMIT_BYTES = 3 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10000;
const FETCH_MAX_REDIRECTS = 5;
const FETCH_USER_AGENT = 'MarloPlayground/0.1 (+https://trymarlo.pages.dev/try/)';
const BROWSER_TIMEOUT_MS = 40000;
/** Statuses that mean "not you" rather than "not here": worth a real browser's try. */
const REFUSALS = new Set([401, 403, 406, 418, 419, 429, 451]);
const FALLBACK_HINT =
  'Some sites refuse every automated request. Open the page and use the bookmarklet, which checks it inside your own browser.';
const PROBLEM_HINT = {
  REDIRECT_REFUSED: 'Enter the final address directly.',
  TOO_MANY_REDIRECTS: 'Enter the final address directly.',
  NOT_HTML: 'Enter the address of a web page.',
  PAGE_TOO_LARGE: 'Save the page and paste the part you want checked.',
};

/** A public http(s) URL on a default port, or a sentence saying why not. */
export function fetchableUrl(raw, ownHost) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    return { error: 'Give a web address under 2048 characters.' };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { error: 'That is not a web address.' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { error: 'Only http and https addresses can be fetched.' };
  }
  if (url.username || url.password) return { error: 'Addresses with credentials are refused.' };
  if (url.port !== '') return { error: 'Only the default ports are fetched.' };
  // `localhost.` is localhost: a final dot only says the name is complete.
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const local =
    host === 'localhost' ||
    ['.localhost', '.local', '.internal', '.home.arpa', '.lan'].some((s) => host.endsWith(s));
  const literal = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[') || host.includes(':');
  if (local || literal || !host.includes('.')) {
    return { error: 'Only public sites are fetched, by name, not by IP address.' };
  }
  if (host === ownHost) return { error: 'This site checks other sites, not itself.' };
  url.hash = '';
  return { url };
}

export function createSiteWorker({ origin, pages, api, tryCsp, outbound = (...a) => fetch(...a) }) {
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const json = (value, status = 200, headers = {}) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
    });
  const problem = (request, status, code, detail, hint, headers = {}) =>
    json(
      {
        type: 'about:blank',
        title: {
          400: 'Bad Request',
          403: 'Forbidden',
          404: 'Not Found',
          405: 'Method Not Allowed',
          406: 'Not Acceptable',
          413: 'Content Too Large',
          415: 'Unsupported Media Type',
          422: 'Unprocessable Content',
          502: 'Bad Gateway',
          504: 'Gateway Timeout',
        }[status],
        status,
        detail,
        instance: new URL(request.url).pathname,
        code,
        hint,
        docs: `${origin}/docs/`,
      },
      status,
      { 'Content-Type': 'application/problem+json; charset=utf-8', ...headers },
    );
  const tools = [
    {
      name: 'marlo_coverage',
      description:
        'Read measured Marlo coverage and engine accuracy. Report the limits alongside findings; this does not scan a page.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'marlo_list_rules',
      description:
        'List ACT rule metadata, implementation status, measurements and routing. This is calibration evidence, not a page scan.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'marlo_explain_rule',
      description:
        'Read one ACT rule and its measured engine accuracy before interpreting a finding. This does not evaluate HTML.',
      inputSchema: {
        type: 'object',
        properties: {
          actRuleId: {
            type: 'string',
            pattern: '^[a-z0-9]{6}$',
            description: 'The ACT rule identifier.',
          },
        },
        required: ['actRuleId'],
        additionalProperties: false,
      },
    },
  ].map((tool) => ({
    ...tool,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }));
  const rpcError = (id, code, message, status = 200) =>
    json({ jsonrpc: '2.0', id, error: { code, message } }, status);

  async function mcp(request) {
    const source = request.headers.get('origin');
    if (source && source !== origin && source !== new URL(request.url).origin) {
      return problem(
        request,
        403,
        'ORIGIN_REJECTED',
        'The request origin is not allowed.',
        'Call the endpoint from a server or its own origin.',
      );
    }
    if (request.method !== 'POST')
      return problem(
        request,
        405,
        'METHOD_NOT_ALLOWED',
        'This stateless MCP endpoint accepts POST only.',
        'POST one JSON-RPC message to /mcp; standalone event streams and sessions are not supported.',
        { Allow: 'POST' },
      );
    const protocol = request.headers.get('mcp-protocol-version');
    if (protocol && !PROTOCOLS.includes(protocol))
      return problem(
        request,
        400,
        'UNSUPPORTED_PROTOCOL',
        'The MCP protocol version is not supported.',
        `Use ${PROTOCOLS.at(-1)}.`,
      );
    const accept = request.headers.get('accept');
    if (
      !accept ||
      quality(accept, 'application/json') === 0 ||
      quality(accept, 'text/event-stream') === 0
    )
      return problem(
        request,
        406,
        'NOT_ACCEPTABLE',
        'MCP clients must accept JSON and event streams.',
        'Send Accept: application/json, text/event-stream.',
      );
    if (
      request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
    )
      return problem(
        request,
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'MCP messages must be JSON.',
        'Send Content-Type: application/json.',
      );
    const body = await readJson(request);
    if (body.tooLarge)
      return problem(
        request,
        413,
        'BODY_TOO_LARGE',
        'The MCP request body exceeds the byte limit.',
        `Keep the request under ${MAX_BODY} bytes.`,
      );
    if (body.invalid) return rpcError(null, -32700, 'The request body is not valid JSON.', 400);
    const message = body.value;
    if (
      !object(message) ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string' ||
      (message.id !== undefined &&
        !(
          typeof message.id === 'string' ||
          (typeof message.id === 'number' && Number.isFinite(message.id))
        )) ||
      (message.params !== undefined && !object(message.params))
    )
      return rpcError(null, -32600, 'Send one JSON-RPC request or notification.', 400);
    if (message.id === undefined) return new Response(null, { status: 202 });
    const reply = (result) => json({ jsonrpc: '2.0', id: message.id, result });
    const toolError = (text) => reply({ isError: true, content: [{ type: 'text', text }] });
    const params = message.params ?? {};
    if (params._meta !== undefined && !object(params._meta))
      return rpcError(message.id, -32602, 'Request metadata must be an object.');
    if (message.method === 'initialize') {
      if (
        typeof params.protocolVersion !== 'string' ||
        !object(params.capabilities) ||
        !object(params.clientInfo) ||
        typeof params.clientInfo.name !== 'string' ||
        typeof params.clientInfo.version !== 'string'
      )
        return rpcError(
          message.id,
          -32602,
          'Initialize requires protocolVersion, capabilities and clientInfo.',
        );
      return reply({
        protocolVersion: PROTOCOLS.includes(params.protocolVersion)
          ? params.protocolVersion
          : PROTOCOLS.at(-1),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'marlo', version: api.openapi.info.version },
        instructions:
          'Read coverage before interpreting rule evidence. Hosted tools expose metadata only. Use the local CLI to scan HTML.',
      });
    }
    if (message.method === 'ping') return reply({});
    if (message.method === 'tools/list') {
      if (Object.keys(params).some((key) => key !== '_meta'))
        return rpcError(message.id, -32602, 'This tool list has no cursor or parameters.');
      return reply({ tools });
    }
    if (message.method === 'tools/call') {
      const args = params.arguments ?? {};
      if (
        typeof params.name !== 'string' ||
        !object(args) ||
        Object.keys(params).some((key) => !['name', 'arguments', '_meta'].includes(key))
      )
        return rpcError(message.id, -32602, 'Provide a tool name and an arguments object.');
      const definition = tools.find((tool) => tool.name === params.name);
      if (!definition)
        return rpcError(
          message.id,
          -32602,
          'Unknown tool. Use tools/list to discover available tools.',
        );
      let value;
      if (params.name === 'marlo_explain_rule') {
        if (
          Object.keys(args).length !== 1 ||
          typeof args.actRuleId !== 'string' ||
          !/^[a-z0-9]{6}$/.test(args.actRuleId)
        )
          return toolError('Provide only actRuleId as a six-character ACT identifier.');
        value = api.rules.rules.find((rule) => rule.id === args.actRuleId);
        if (!value)
          return reply({
            isError: true,
            content: [
              {
                type: 'text',
                text: 'ACT rule not found. Use marlo_list_rules for available identifiers.',
              },
            ],
          });
      } else {
        if (Object.keys(args).length)
          return toolError('This tool takes an empty arguments object.');
        value = params.name === 'marlo_coverage' ? api.coverage : api.rules;
      }
      return reply({
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value,
        isError: false,
      });
    }
    return rpcError(
      message.id,
      -32601,
      'Unknown method. Use initialize, ping, tools/list or tools/call.',
    );
  }

  /**
   * The plain fetch: one GET from this Worker, following public redirects only. Returns the
   * page as a response, or the problem to report and whether a real browser might succeed
   * where this did not. Sites that refuse Cloudflare's Workers by network or by header
   * often serve the same page to a browser, so a refusal is worth one more try; an address
   * the rules refuse, a page that is not HTML or is too large, is not.
   */
  async function plainFetch(first, ownHost) {
    let current = first;
    const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    for (let hop = 0; hop <= FETCH_MAX_REDIRECTS; hop += 1) {
      let upstream;
      try {
        upstream = await outbound(current.href, {
          method: 'GET',
          redirect: 'manual',
          signal: deadline,
          headers: { 'User-Agent': FETCH_USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
        });
      } catch (error) {
        const timedOut =
          error instanceof Error && /timeout|abort/i.test(error.name + error.message);
        return {
          retryable: true,
          problem: timedOut
            ? [504, 'UPSTREAM_TIMEOUT', 'The site took longer than ten seconds to answer.']
            : [502, 'UPSTREAM_UNREACHABLE', 'The site could not be reached.'],
        };
      }
      if ([301, 302, 303, 307, 308].includes(upstream.status)) {
        const location = upstream.headers.get('location');
        const next =
          location === null
            ? { error: 'A redirect without a destination.' }
            : !URL.canParse(location, current)
              ? { error: 'The destination is not a web address.' }
              : fetchableUrl(new URL(location, current).href, ownHost);
        if (next.error)
          return {
            retryable: false,
            problem: [
              502,
              'REDIRECT_REFUSED',
              `The site redirected somewhere this fetch will not follow. ${next.error}`,
            ],
          };
        current = next.url;
        continue;
      }
      if (!upstream.ok)
        return {
          retryable: REFUSALS.has(upstream.status) || upstream.status >= 500,
          problem: [
            502,
            'UPSTREAM_STATUS',
            `The site answered with status ${String(upstream.status)}.`,
          ],
        };
      const type = upstream.headers.get('content-type') ?? '';
      if (!/^\s*(text\/html|application\/xhtml\+xml)/i.test(type))
        return {
          retryable: false,
          problem: [
            422,
            'NOT_HTML',
            `The address returned ${type || 'an unlabelled response'}, not an HTML page.`,
          ],
        };
      const declared = Number(upstream.headers.get('content-length'));
      if (declared > FETCH_LIMIT_BYTES)
        return {
          retryable: false,
          problem: [413, 'PAGE_TOO_LARGE', 'The page is larger than three megabytes.'],
        };
      let seen = 0;
      const capped = (upstream.body ?? new Response('').body).pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            seen += chunk.byteLength;
            if (seen > FETCH_LIMIT_BYTES)
              controller.error(new Error('The page is larger than three megabytes.'));
            else controller.enqueue(chunk);
          },
        }),
      );
      return { response: pageResponse(capped, current.href, type, 'fetch') };
    }
    return {
      retryable: false,
      problem: [502, 'TOO_MANY_REDIRECTS', 'The site redirected more than five times.'],
    };
  }

  /** Bytes, labelled so a browser will never render them as a page of this origin. */
  function pageResponse(body, finalUrl, type, via) {
    return new Response(body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Marlo-Final-Url': finalUrl,
        'X-Marlo-Content-Type': type,
        'X-Marlo-Via': via,
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
      },
    });
  }

  /**
   * The same page, loaded by a real browser in Cloudflare's Browser Run, through the
   * marlo-fetcher Worker. That Worker has no public address; this service binding is the
   * only way to reach it. DECISIONS.md D-015.
   */
  async function browserFetch(fetcher, url) {
    let reply;
    try {
      reply = await fetcher.fetch('https://marlo-fetcher/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.href }),
        signal: AbortSignal.timeout(BROWSER_TIMEOUT_MS),
      });
    } catch {
      return { problem: [504, 'BROWSER_TIMEOUT', 'A browser could not load the page in time.'] };
    }
    if (!reply.ok) {
      let detail = 'A browser could not load the page either.';
      try {
        detail = (await reply.json()).detail ?? detail;
      } catch {
        // Keep the general sentence.
      }
      return { problem: [502, 'BROWSER_FAILED', detail] };
    }
    const bytes = new Uint8Array(await reply.arrayBuffer());
    if (bytes.byteLength > FETCH_LIMIT_BYTES)
      return { problem: [413, 'PAGE_TOO_LARGE', 'The page is larger than three megabytes.'] };
    return { response: pageResponse(bytes, url.href, 'text/html; charset=utf-8', 'browser') };
  }

  async function fetchPage(request, env) {
    // Browsers send Sec-Fetch-Site on every request. Requiring same-origin keeps other
    // websites' scripts from using this as a proxy; a client that forges it gains a capped,
    // HTML-only fetch it could make itself.
    if (request.headers.get('sec-fetch-site') !== 'same-origin')
      return problem(
        request,
        403,
        'SAME_ORIGIN_ONLY',
        'This fetch serves the playground on this site only.',
        'Use the playground at /try/, or fetch the page yourself and paste its HTML.',
      );
    const ownHost = new URL(origin).hostname;
    const params = new URL(request.url).searchParams;
    const first = fetchableUrl(params.get('url'), ownHost);
    if (first.error)
      return problem(request, 400, 'URL_REFUSED', first.error, 'Enter a public https address.');
    const fetcher = env?.FETCHER;
    // render=1 asks for the browser directly: the playground sends it when the plain HTML
    // turned out to be a page that builds itself with JavaScript.
    const wantsBrowser = params.get('render') === '1';
    let refused = null;
    if (!wantsBrowser) {
      const plain = await plainFetch(first.url, ownHost);
      if (plain.response) return plain.response;
      if (!plain.retryable || fetcher === undefined) {
        const [status, code, detail] = plain.problem;
        return problem(request, status, code, detail, PROBLEM_HINT[code] ?? FALLBACK_HINT);
      }
      refused = plain.problem;
    } else if (fetcher === undefined) {
      return problem(
        request,
        503,
        'BROWSER_UNAVAILABLE',
        'No browser is available to load this page.',
        FALLBACK_HINT,
      );
    }
    const viaBrowser = await browserFetch(fetcher, first.url);
    if (viaBrowser.response) return viaBrowser.response;
    // The browser got further than the plain fetch when it found the page and it was too
    // large, so that is the answer to give.
    if (refused === null || viaBrowser.problem[1] === 'PAGE_TOO_LARGE') {
      const [status, code, detail] = viaBrowser.problem;
      return problem(request, status, code, detail, PROBLEM_HINT[code] ?? FALLBACK_HINT);
    }
    const [status, code, detail] = refused;
    return problem(request, status, code, `${detail} ${viaBrowser.problem[2]}`, FALLBACK_HINT);
  }

  async function handle(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/mcp' || path === '/mcp/') return mcp(request);
    const isApi = path === '/api' || path.startsWith('/api/');
    const machine = isApi || path === '/openapi.json' || path === '/.well-known/mcp';
    if (request.method === 'OPTIONS' && machine)
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Accept, Content-Type',
        },
      });
    if (!['GET', 'HEAD'].includes(request.method))
      return problem(
        request,
        405,
        'METHOD_NOT_ALLOWED',
        'This resource is read-only.',
        'Use GET or HEAD to read this resource.',
        { Allow: 'GET, HEAD, OPTIONS' },
      );
    if (path === '/try/fetch') return fetchPage(request, env);
    if (machine) {
      if (quality(request.headers.get('accept'), 'application/json') === 0)
        return problem(
          request,
          406,
          'NOT_ACCEPTABLE',
          'This resource is available as JSON.',
          'Send Accept: application/json.',
        );
      const resources = {
        '/api/v1/coverage': api.coverage,
        '/api/v1/rules': api.rules,
        '/api/v1/calibration': api.calibration,
        '/openapi.json': api.openapi,
        '/.well-known/mcp': api.mcpManifest,
      };
      if (Object.hasOwn(resources, path)) return json(resources[path]);
      if (path.startsWith('/api/v1/rules/')) {
        const id = path.slice('/api/v1/rules/'.length);
        if (!/^[a-z0-9]{6}$/.test(id))
          return problem(
            request,
            400,
            'INVALID_RULE_ID',
            'ACT rule identifiers contain six lowercase letters or digits.',
            'Read /api/v1/rules for valid identifiers.',
          );
        const rule = api.rules.rules.find((entry) => entry.id === id);
        if (rule) return json(rule);
        return problem(
          request,
          404,
          'RULE_NOT_FOUND',
          'This ACT rule is not in the published corpus.',
          'Read /api/v1/rules for available rules.',
        );
      }
      return problem(
        request,
        404,
        'RESOURCE_NOT_FOUND',
        'This API resource does not exist.',
        'Use /openapi.json to discover supported endpoints.',
      );
    }
    if (url.search) url.search = '';
    const key = path === '/index.html' ? '/' : path.replace(/\/index\.html$/, '/');
    const canonical =
      key !== '/' && !key.endsWith('/') && Object.hasOwn(pages, `${key}/`) ? `${key}/` : key;
    if (Object.hasOwn(pages, canonical)) {
      const accept = request.headers.get('accept');
      const md = quality(accept, 'text/markdown');
      const html = quality(accept, 'text/html');
      if (Math.max(md, html) === 0)
        return problem(
          request,
          406,
          'NOT_ACCEPTABLE',
          'This page is available as HTML or Markdown.',
          'Send Accept: text/html or Accept: text/markdown.',
        );
      if (prefersMarkdown(accept))
        return new Response(pages[canonical], {
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        });
      url.pathname = canonical;
      const headers = new Headers(request.headers);
      headers.set('Accept', 'text/html');
      return env.ASSETS.fetch(new Request(url, { method: 'GET', headers }));
    }
    if (path.startsWith('/_') || path === '/404.html') return missing(request, env);
    const asset = await env.ASSETS.fetch(
      new Request(url, { method: 'GET', headers: request.headers }),
    );
    if (asset.status === 404) return missing(request, env);
    if (path.endsWith('.md')) {
      const headers = new Headers(asset.headers);
      headers.set('Content-Type', 'text/markdown; charset=utf-8');
      return new Response(asset.body, { status: asset.status, headers });
    }
    return asset;
  }

  async function missing(request, env) {
    const accept = request.headers.get('accept');
    if (prefersMarkdown(accept))
      return new Response(
        '# Resource not found\n\nThis Marlo resource does not exist. Check the URL or start with the [developer documentation](/docs/), [sitemap](/sitemap.xml), or [resource guide](/llms.txt).\n',
        { status: 404, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } },
      );
    const url = new URL('/404.html', request.url);
    const html = await env.ASSETS.fetch(new Request(url));
    return new Response(html.body, {
      status: 404,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }

  return {
    async fetch(request, env) {
      const response = await handle(request, env);
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(SECURITY)) headers.set(name, value);
      // /try/ is the one page that runs a script, and the script is Marlo. Its policy allows
      // script from this origin, inline styles in the markup a visitor pastes, and no request.
      if (tryCsp && new URL(request.url).pathname.startsWith('/try/'))
        headers.set('Content-Security-Policy', tryCsp);
      headers.set(
        'Vary',
        [
          ...new Set([
            ...(headers.get('Vary') ?? '')
              .split(',')
              .map((v) => v.trim())
              .filter(Boolean),
            'Accept',
          ]),
        ].join(', '),
      );
      headers.set(
        'Link',
        `</llms.txt>; rel="describedby", </openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json", </developers/>; rel="service-doc"`,
      );
      headers.set(
        'Cache-Control',
        new URL(request.url).pathname.startsWith('/mcp') || response.status >= 400
          ? 'no-store'
          : (headers.get('Cache-Control') ?? 'public, max-age=300, must-revalidate'),
      );
      if (
        new URL(request.url).pathname.startsWith('/api/') ||
        ['/openapi.json', '/.well-known/mcp'].includes(new URL(request.url).pathname)
      )
        headers.set('Access-Control-Allow-Origin', '*');
      return new Response(request.method === 'HEAD' ? null : response.body, {
        status: response.status,
        headers,
      });
    },
  };
}
