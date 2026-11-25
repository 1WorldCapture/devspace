import { isJsonString } from "./json-value.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";
import { localAccessToken } from "./local-access.js";
import { SqliteOAuthStore } from "./oauth-store.js";
import { createServer } from "./server.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";

interface HttpTestResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function sendHttpRequest(
  targetUrl: string,
  options: {
    method?: string;
    headers?: OutgoingHttpHeaders;
    body?: string;
  } = {},
): Promise<HttpTestResponse> {
  return new Promise((resolve, reject) => {
    const req = request(targetUrl, {
      method: options.method ?? "GET",
      headers: options.headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });

    req.on("error", reject);

    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

test("HTTP MCP enforces canonical and exact alias bearer resources", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-http-oauth-"));
  const canonical = "https://agent.example.com/mcp";
  const alias = "https://tunnel.example.com/v1/mcp/tunnel_123";

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { publicBaseUrl: "https://agent.example.com" },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    oauth: { allowedResourceUrls: [alias] },
    logging: { level: "silent" },
  }));

  const store = new SqliteOAuthStore(config.stateDir);

  const client = store.registerClient({
    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  }, config.oauth.allowedRedirectHosts);

  const cases = [
    { resource: canonical, accepted: true },
    { resource: alias, accepted: true },
    { resource: `${alias}/child`, accepted: false },
    { resource: `${alias}?other=1`, accepted: false },
    { resource: "https://tunnel.example.com/v1/mcp/other", accepted: false },
  ];

  for (const { resource } of cases) {
    store.saveAccessToken(createHash("sha256").update(resource).digest("base64url"), {
      clientId: client.client_id, scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600, resource,
    });
  }

  store.close();
  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && !isJsonString(address));

  for (const { resource, accepted } of cases) {
    const response: Response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resource}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "resource-test", version: "1.0.0" } },
      }),
      signal: AbortSignal.timeout(5000),
    });

    const body = await response.text();
    assert.equal(response.status, accepted ? 200 : 401, `${resource}: ${body}`);

    if (accepted) assert.match(body, /"serverInfo"/);
  }
});

test("HTTP MCP accepts the local access token only for loopback Hosts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-http-local-"));

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { publicBaseUrl: "https://tunnel.example.com" },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    logging: { level: "silent" },
  }));

  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && !isJsonString(address));
  const localToken = localAccessToken(config.oauth.ownerToken);

  const cases = [
    { host: `127.0.0.1:${address.port}`, token: localToken, status: 200 },
    { host: `localhost:${address.port}`, token: localToken, status: 200 },
    // A tunnel connects from loopback too but forwards its public Host.
    { host: "tunnel.example.com", token: localToken, status: 401 },
    { host: `127.0.0.1:${address.port}`, token: config.oauth.ownerToken, status: 401 },
    { host: `127.0.0.1:${address.port}`, token: `${localToken}x`, status: 401 },
  ];

  for (const { host, token, status } of cases) {
    const body = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "local-test", version: "1.0.0" } },
    });

    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1",
        port: address.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: host,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
      }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      });

      req.on("error", reject);
      req.end(body);
    });

    assert.equal(response.status, status, `${host} ${token === localToken ? "local token" : "other token"}: ${response.body}`);

    if (status === 200) assert.match(response.body, /"serverInfo"/);
  }
});

test("direct loopback clients get matching OAuth discovery and tokens without changing publicBaseUrl", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-loopback-oauth-"));
  const publicBaseUrl = "https://agent.example.com";

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { publicBaseUrl },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    logging: { level: "silent" },
  }));

  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && !isJsonString(address));

  const port = address.port;
  const loopbackBase = `http://127.0.0.1:${port}`;

  const initializeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex-mcp-client", version: "0.171.0" } },
  });

  // 1. Direct loopback discovery across 127.0.0.1, localhost, and [::1].
  const challenge = await sendHttpRequest(`${loopbackBase}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: initializeBody,
  });

  assert.equal(challenge.status, 401);
  assert.match(
    String(challenge.headers["www-authenticate"] ?? ""),
    new RegExp(`resource_metadata="http://127\\.0\\.0\\.1:${port}/\\.well-known/oauth-protected-resource/mcp"`),
  );

  for (const hostHeader of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
    const expectedOrigin = `http://${hostHeader}`;

    const prm = await sendHttpRequest(`${loopbackBase}/.well-known/oauth-protected-resource/mcp`, {
      headers: { host: hostHeader },
    });

    assert.equal(prm.status, 200, `${hostHeader}: ${prm.body}`);
    // SAFETY: The surrounding checks or construction already match this type.
    const prmJson = JSON.parse(prm.body) as { resource?: string; authorization_servers?: string[] };
    assert.equal(prmJson.resource, `${expectedOrigin}/mcp`);
    assert.deepEqual(prmJson.authorization_servers, [`${expectedOrigin}/`]);

    const asMeta = await sendHttpRequest(`${loopbackBase}/.well-known/oauth-authorization-server`, {
      headers: { host: hostHeader },
    });

    assert.equal(asMeta.status, 200, `${hostHeader}: ${asMeta.body}`);

    // SAFETY: The surrounding checks or construction already match this type.
    const asJson = JSON.parse(asMeta.body) as {
      issuer?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
      registration_endpoint?: string;
      revocation_endpoint?: string;
    };

    assert.equal(asJson.issuer, `${expectedOrigin}/`);
    assert.equal(asJson.authorization_endpoint, `${expectedOrigin}/authorize`);
    assert.equal(asJson.token_endpoint, `${expectedOrigin}/token`);
    assert.equal(asJson.registration_endpoint, `${expectedOrigin}/register`);
    assert.equal(asJson.revocation_endpoint, `${expectedOrigin}/revoke`);
  }

  // 2. Public tunnel & forwarded requests keep publicBaseUrl metadata and reject loopback resources.
  const proxiedHeaderSets: OutgoingHttpHeaders[] = [
    { host: "agent.example.com" },
    { host: `127.0.0.1:${port}`, "x-forwarded-proto": "https" },
  ];

  for (const headers of proxiedHeaderSets) {
    const publicChallenge = await sendHttpRequest(`${loopbackBase}/mcp`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initializeBody,
    });

    assert.equal(publicChallenge.status, 401);
    assert.match(
      String(publicChallenge.headers["www-authenticate"] ?? ""),
      /resource_metadata="https:\/\/agent\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/,
    );

    const publicPrm = await sendHttpRequest(`${loopbackBase}/.well-known/oauth-protected-resource/mcp`, { headers });
    assert.equal(publicPrm.status, 200);
    // SAFETY: The surrounding checks or construction already match this type.
    const publicPrmJson = JSON.parse(publicPrm.body) as { resource?: string; authorization_servers?: string[] };
    assert.equal(publicPrmJson.resource, `${publicBaseUrl}/mcp`);
    assert.deepEqual(publicPrmJson.authorization_servers, [`${publicBaseUrl}/`]);

    const publicAs = await sendHttpRequest(`${loopbackBase}/.well-known/oauth-authorization-server`, { headers });
    assert.equal(publicAs.status, 200);
    // SAFETY: The surrounding checks or construction already match this type.
    const publicAsJson = JSON.parse(publicAs.body) as { issuer?: string };
    assert.equal(publicAsJson.issuer, `${publicBaseUrl}/`);
  }

  // 3. Full loopback OAuth flow, refresh, and token isolation.
  const redirectUri = "http://127.0.0.1:45678/callback";

  const registration = await fetch(`${loopbackBase}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Codex",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });

  assert.equal(registration.status, 201, await registration.clone().text());
  // SAFETY: The surrounding checks or construction already match this type.
  const client = await registration.json() as { client_id?: string };
  assert.ok(client.client_id);

  const verifier = "devspace-loopback-oauth-verifier-0123456789";
  const challengeHash = createHash("sha256").update(verifier).digest("base64url");
  const loopbackResource = `${loopbackBase}/mcp`;

  const rejectedAuthorize = await sendHttpRequest(
    `${loopbackBase}/authorize?${new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challengeHash,
      code_challenge_method: "S256",
      scope: "devspace",
      resource: loopbackResource,
      state: "tunnel-reject",
    }).toString()}`,
    { headers: { host: "agent.example.com" } },
  );

  assert.equal(rejectedAuthorize.status, 302);
  assert.equal(new URL(String(rejectedAuthorize.headers.location)).searchParams.get("error"), "invalid_request");

  const authGet = await fetch(
    `${loopbackBase}/authorize?${new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challengeHash,
      code_challenge_method: "S256",
      scope: "devspace",
      resource: loopbackResource,
      state: "loopback-ok",
    }).toString()}`,
  );

  assert.equal(authGet.status, 200);
  assert.match(await authGet.text(), /Connect DevSpace/);

  const approval = await fetch(`${loopbackBase}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challengeHash,
      code_challenge_method: "S256",
      scope: "devspace",
      resource: loopbackResource,
      state: "loopback-ok",
      owner_token: config.oauth.ownerToken,
    }),
    redirect: "manual",
  });

  assert.equal(approval.status, 302);
  const code = new URL(approval.headers.get("location") ?? "").searchParams.get("code");
  assert.ok(code);

  const tokenRes = await fetch(`${loopbackBase}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: loopbackResource,
    }),
  });

  assert.equal(tokenRes.status, 200, await tokenRes.clone().text());
  // SAFETY: The surrounding checks or construction already match this type.
  const tokens = await tokenRes.json() as { access_token?: string; refresh_token?: string };
  assert.ok(tokens.access_token && tokens.refresh_token);

  const mcpInit = await sendHttpRequest(`${loopbackBase}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: initializeBody,
  });

  assert.equal(mcpInit.status, 200, mcpInit.body);
  assert.match(mcpInit.body, /"serverInfo"/);

  const refreshRes = await fetch(`${loopbackBase}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: client.client_id,
      refresh_token: tokens.refresh_token,
      resource: loopbackResource,
    }),
  });

  assert.equal(refreshRes.status, 200, await refreshRes.clone().text());
  // SAFETY: The surrounding checks or construction already match this type.
  const refreshed = await refreshRes.json() as { access_token?: string };
  assert.ok(refreshed.access_token);

  const refreshedInit = await sendHttpRequest(`${loopbackBase}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${refreshed.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: initializeBody,
  });

  assert.equal(refreshedInit.status, 200, refreshedInit.body);

  // Loopback token must be rejected if replayed over tunnel Host or forwarded proxy headers.
  for (const replayHeaders of proxiedHeaderSets) {
    const replay = await sendHttpRequest(`${loopbackBase}/mcp`, {
      method: "POST",
      headers: {
        ...replayHeaders,
        authorization: `Bearer ${refreshed.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initializeBody,
    });

    assert.equal(replay.status, 401, replay.body);
  }

  // Tokens minted for wrong loopback port or child path must be rejected.
  const tokenStore = new SqliteOAuthStore(config.stateDir);

  for (const badResource of [`http://127.0.0.1:1/mcp`, `${loopbackResource}/child`]) {
    const rawToken = `bad-${badResource}`;
    tokenStore.saveAccessToken(createHash("sha256").update(rawToken).digest("base64url"), {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: badResource,
    });

    const badRes = await sendHttpRequest(`${loopbackBase}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initializeBody,
    });

    assert.equal(badRes.status, 401, `${badResource}: ${badRes.body}`);
  }

  tokenStore.close();
});
