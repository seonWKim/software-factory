// The `container` sandbox's network (design 05-sandbox.md, Container network). A run container reaches only the
// hosts the factory already talks to: the `http` network probe's targets (`probeTargets`, src/impl/network-probe/),
// read through the plugin registry, so no second host list exists (decision 1, 2026-12-15). With no host on it,
// the container gets no network at all. Otherwise it sits alone on an `--internal` network, which has no route out,
// and its one way out is an egress proxy container on that network and the engine's default bridge, which forwards
// only to the listed host:port pairs (decision 2). Engine arguments only: container-sandbox.ts runs each after the
// engine CLI name.

/** The port the egress proxy listens on inside its container. */
export const PROXY_PORT = 3128;
/** The line the proxy writes to its log for each refused host; `deniedHosts` reads it back at destroy. */
export const DENIED = "sf-proxy: denied ";

/** The run container's internal network and its egress proxy, for run folder `id`. */
export const networkName = (id: string): string => `sf-${id}-net`;
export const proxyName = (id: string): string => `sf-${id}-proxy`;
/** The run folder id a container name belongs to: the run container `sf-<id>` or its proxy `sf-<id>-proxy`. */
export const runIdOf = (name: string): string => name.replace(/^sf-/, "").replace(/-proxy$/, "");

const DEFAULT_PORT: Readonly<Record<string, string>> = { "https:": "443", "http:": "80" };

/** Each target URL as `host:port` (lowercase, the scheme's port when none is written), without duplicates; an unparsable one is left out. */
export function allowedHosts(targets: readonly string[]): string[] {
  const out = new Set<string>();
  for (const t of targets) {
    try {
      const u = new URL(t);
      const port = u.port || DEFAULT_PORT[u.protocol];
      if (u.hostname && port) out.add(`${u.hostname.toLowerCase()}:${port}`);
    } catch {
      // not a URL: no host to allow
    }
  }
  return [...out];
}

/** The allowlist from a built network probe: its `targets` (the http probe's probeTargets) as host:port pairs; none without them, so no network. */
export function probeAllowlist(probe: unknown): string[] {
  const targets = typeof probe === "object" && probe !== null ? (probe as { targets?: unknown }).targets : undefined;
  return Array.isArray(targets) ? allowedHosts(targets.filter((t): t is string => typeof t === "string")) : [];
}

/** The run container's network flags: no network with an empty allowlist, else the internal network and the proxy's address. */
export function networkFlags(id: string, allow: readonly string[]): string[] {
  if (allow.length === 0) return ["--network", "none"];
  const url = `http://${proxyName(id)}:${PROXY_PORT}`;
  const env = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].flatMap((k) => ["--env", `${k}=${url}`]);
  return ["--network", networkName(id), ...env, "--env", "NO_PROXY=", "--env", "no_proxy="];
}

/**
 * The engine subcommands that make run folder `id`'s network before its container starts, in order: the internal network,
 * the proxy container on the default bridge, the proxy joined to the internal network, the proxy started. None with
 * an empty allowlist. The proxy runs the sandbox image's node with the same hardening as the run container.
 */
export function networkSetup(id: string, label: string, image: string, allow: readonly string[], user?: string): string[][] {
  if (allow.length === 0) return [];
  return [
    ["network", "create", "--internal", "--label", label, networkName(id)],
    [
      "container", "create", "--rm", "--init", "--name", proxyName(id), "--label", label, "--network", "bridge",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", ...(user ? ["--user", user] : []),
      image, "node", "-e", PROXY, JSON.stringify(allow),
    ],
    ["network", "connect", networkName(id), proxyName(id)],
    ["container", "start", proxyName(id)],
  ];
}

/** The engine subcommands that remove run folder `id`'s proxy, then its network; each may fail when it is already gone. */
export const networkTeardown = (id: string): string[][] => [
  ["container", "rm", "--force", proxyName(id)],
  ["network", "rm", networkName(id)],
];

/** The hosts the proxy refused, from its log, without duplicates. */
export function deniedHosts(log: string): string[] {
  return [...new Set(log.split("\n").filter((l) => l.startsWith(DENIED)).map((l) => l.slice(DENIED.length).trim()).filter(Boolean))];
}

/**
 * The egress proxy, run as `node -e PROXY '<allow JSON>'`: a `CONNECT host:port` (HTTPS) is tunnelled and a plain
 * `http://` request forwarded only when its host:port is on the list; anything else gets a 403 naming the host,
 * which the agent's command shows, and a DENIED line in the proxy's log.
 */
export const PROXY = [
  "const net=require('node:net'),http=require('node:http');",
  "const allow=new Set(JSON.parse(process.argv[1]));",
  "const deny=(h)=>{console.log('" + DENIED + "'+h);return 'sf-proxy: '+h+' is not on the container allowlist (docs/plugins/sandbox.md)\\n'};",
  "const split=(k)=>{const i=k.lastIndexOf(':');return [k.slice(0,i),Number(k.slice(i+1))]};",
  "const s=http.createServer((req,res)=>{let u=null;try{u=new URL(req.url)}catch{}",
  "const k=u&&u.protocol==='http:'?u.hostname.toLowerCase()+':'+(u.port||'80'):String(req.url);",
  "if(!allow.has(k)){res.writeHead(403).end(deny(k));return}",
  "const up=http.request({host:u.hostname,port:u.port||80,method:req.method,path:u.pathname+u.search,headers:req.headers},(r)=>{res.writeHead(r.statusCode,r.headers);r.pipe(res)});",
  "up.on('error',()=>res.writeHead(502).end());req.pipe(up)});",
  "s.on('connect',(req,sock,head)=>{const k=String(req.url).toLowerCase();sock.on('error',()=>{});",
  "if(!allow.has(k)){sock.end('HTTP/1.1 403 Forbidden\\r\\n\\r\\n'+deny(k));return}",
  "const [h,p]=split(k);const up=net.connect(p,h,()=>{sock.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');up.write(head);up.pipe(sock);sock.pipe(up)});",
  "up.on('error',()=>sock.destroy());sock.on('close',()=>up.destroy())});",
  `s.listen(${PROXY_PORT});`,
].join("");
