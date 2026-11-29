import { EventEmitter } from "node:events";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
  broadcastFlow,
  createApp,
  createCaptureApp,
  createEventHub,
  dashboardStaticDirs
} from "../app.js";
import { FlowStore } from "../flowStore.js";
import { RuleStore } from "../ruleStore.js";
import type { CapturedFlow, RawCapturedFlow } from "../types.js";

afterEach(() => {
  vi.doUnmock("node:http");
  vi.doUnmock("../config.js");
  vi.doUnmock("../lan.js");
  vi.useRealTimers();
});

describe("createApp", () => {
  it("serves built dashboard assets before source public assets", () => {
    expect(dashboardStaticDirs("/repo")).toEqual(["/repo/dist/public", "/repo/public"]);
  });

  it("returns status", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
      dashboardPort: 5177
    });

    const response = await request(app).get("/api/status").expect(200);
    expect(response.body).not.toHaveProperty("proxy");
    expect(response.body).not.toHaveProperty("onboarding");
    expect(response.body).not.toHaveProperty("mitmproxy");
    expect(response.body.relay.rela.baseUrl).toBe("http://192.168.1.10:5177/relay/rela");
    expect(response.body.relay.rela.targetOrigin).toBe("https://api.rela.me");
    expect(response.body.relay.rela.allowedHosts).toEqual(
      expect.arrayContaining([
        "api.rela.me",
        "api-gateway.rela.me",
        "test-api.rela.me",
        "test-api-gateway.rela.me",
        "pre-api-gateway.rela.me",
        "ali-pre-api.rela.me",
        "go-rela.me",
        "test-go-room-server.rela.me",
        "go-rela-pre.rela.me",
        "test-report-api.rela.me"
      ])
    );
    expect(response.body.relay.rela.allowedHosts).not.toEqual(
      expect.arrayContaining([
        "benchmark-api.rela.me",
        "go-rela-benchmark.rela.me",
        "web-api.rela.me",
        "test-web-api.rela.me",
        "pre-web-api.rela.me"
      ])
    );
    expect(response.body.lanAddresses[0].address).toBe("192.168.1.10");
  });

  it("assigns each dashboard browser a stable capture session and QR payload", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
      dashboardPort: 5177
    });
    const firstBrowser = request.agent(app);
    const secondBrowser = request.agent(app);

    const firstStatus = await firstBrowser.get("/api/status").expect(200);
    const firstStatusAgain = await firstBrowser.get("/api/status").expect(200);
    const secondStatus = await secondBrowser.get("/api/status").expect(200);

    expect(setCookieHeaders(firstStatus).join(";")).toContain("rela_capture_sid=");
    expect(firstStatus.body.session.id).toMatch(/^cap_[A-Za-z0-9_-]{24,}$/);
    expect(firstStatusAgain.body.session.id).toBe(firstStatus.body.session.id);
    expect(secondStatus.body.session.id).not.toBe(firstStatus.body.session.id);
    expect(firstStatus.body.session.qrPayload).toEqual({
      type: "rela_capture_session",
      version: 1,
      relayBaseUrl: "http://192.168.1.10:5177/relay/rela",
      sessionId: firstStatus.body.session.id,
      headerName: "X-Rela-Capture-Session"
    });

    const qr = await firstBrowser.get("/api/session/qr.svg").expect(200);
    expect(qr.headers["content-type"]).toContain("image/svg+xml");
    expect(qr.text ?? qr.body.toString("utf8")).toContain("<svg");
  });

  it("manages capture projects and routes relay traffic by project path", async () => {
    const upstream = http.createServer((request, response) => {
      response.statusCode = 200;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ ok: true, host: request.headers.host, url: request.url }));
    });
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));

    try {
      const upstreamAddress = upstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`,
        relayHostOverrides: {
          "demo-api.example.com": `http://127.0.0.1:${upstreamAddress.port}`
        }
      });
      const browser = request.agent(app);
      const session = (await browser.get("/api/status").expect(200)).body.session.id;

      const projectsBefore = await browser.get("/api/projects").expect(200);
      expect(projectsBefore.body.defaultProjectId).toBe("rela");
      expect(projectsBefore.body.projects[0]).toMatchObject({
        id: "rela",
        name: "热拉",
        type: "rela_capture_session",
        relayBaseUrl: "http://192.168.1.10:5177/relay/rela"
      });
      const updatedDefault = await browser
        .patch("/api/projects/rela")
        .send({ type: "broken_capture_session" })
        .expect(200);
      expect(updatedDefault.body.project.type).toBe("rela_capture_session");
      expect(updatedDefault.body.project.relayPath).toBe("/relay/rela");

      const created = await browser
        .post("/api/projects")
        .send({
          name: "Demo App",
          type: "demo_capture_session",
          targetOrigin: `http://127.0.0.1:${upstreamAddress.port}`,
          allowedHosts: ["demo-api.example.com"]
        })
        .expect(201);
      expect(created.body.project).toMatchObject({
        name: "Demo App",
        type: "demo_capture_session",
        relayPath: "/relay/demo_capture_session",
        relayBaseUrl: "http://192.168.1.10:5177/relay/demo_capture_session"
      });

      const projectId = created.body.project.id as string;
      const qr = await browser
        .get(`/api/session/qr.svg?projectId=${encodeURIComponent(projectId)}`)
        .expect(200);
      expect(qr.headers["content-type"]).toContain("image/svg+xml");
      await request(app).get("/relay").expect(404);

      await request(app)
        .get("/relay/demo_capture_session/v1/demo?debug=1")
        .set("X-Rela-Capture-Session", session)
        .set("X-Rela-Original-Host", "demo-api.example.com")
        .expect(200);
      await request(app)
        .get("/relay/rela/v1/default")
        .set("X-Rela-Capture-Session", session)
        .expect(200);

      const demoFlows = await browser
        .get(`/api/flows?projectId=${encodeURIComponent(projectId)}`)
        .expect(200);
      expect(demoFlows.body.flows).toHaveLength(1);
      expect(demoFlows.body.flows[0]).toMatchObject({
        projectId,
        projectName: "Demo App",
        projectType: "demo_capture_session",
        path: "/v1/demo?debug=1"
      });

      await browser
        .post(`/api/flows/clear?projectId=${encodeURIComponent(projectId)}`)
        .expect(200);
      expect(
        (await browser.get(`/api/flows?projectId=${encodeURIComponent(projectId)}`).expect(200))
          .body.flows
      ).toHaveLength(0);
      expect((await browser.get("/api/flows?projectId=rela").expect(200)).body.flows).toHaveLength(1);

      await browser.patch(`/api/projects/${encodeURIComponent(projectId)}`).send({ enabled: false }).expect(200);
      await request(app)
        .get("/relay/demo_capture_session/v1/demo")
        .set("X-Rela-Capture-Session", session)
        .expect(404);
      await browser.delete(`/api/projects/${encodeURIComponent(projectId)}`).expect(200);
      await browser.delete("/api/projects/rela").expect(404);
    } finally {
      await closeServer(upstream);
    }
  });

  it("does not expose system proxy onboarding routes", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
      dashboardPort: 5177
    });

    await request(app).get("/api/onboarding").expect(404);
    await request(app).get("/api/onboarding/qr.svg").expect(404);
    await request(app).get("/mobile-setup").expect(404);
    await request(app).get("/profiles/ios-proxy.mobileconfig").expect(404);
  });

  it("relays Rela app API requests and records the exchange", async () => {
    const upstream = http.createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        expect(request.method).toBe("POST");
        expect(request.url).toBe("/v1/me?debug=1");
        expect(request.headers.authorization).toBe("Bearer debug-token");
        expect(request.headers.host).toBe(`127.0.0.1:${(upstream.address() as AddressInfo).port}`);

        response.statusCode = 201;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.end(JSON.stringify({ ok: true, body: JSON.parse(body) }));
      });
    });
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));

    try {
      const upstreamAddress = upstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`
      });

      const response = await request(app)
        .post("/relay/rela/v1/me?debug=1")
        .set("authorization", "Bearer debug-token")
        .send({ hello: "relay" })
        .expect(201);

      expect(response.body).toEqual({ ok: true, body: { hello: "relay" } });
      expect(store.size()).toBe(1);

      const [flow] = store.listFlows({});
      expect(flow).toMatchObject({
        method: "POST",
        scheme: "http",
        host: "127.0.0.1",
        port: upstreamAddress.port,
        path: "/v1/me?debug=1",
        statusCode: 201,
        isTlsIntercepted: false
      });
      expect(flow.requestBodyPreview.preview).toContain('"hello":"relay"');
      expect(flow.responseBodyPreview.preview).toContain('"ok":true');
    } finally {
      await closeServer(upstream);
    }
  });

  it("routes live service relay requests by their X-Rela-Original-Host header", async () => {
    const fallbackUpstream = http.createServer((_request, response) => {
      response.statusCode = 200;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ ok: true, from: "fallback" }));
    });
    fallbackUpstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => fallbackUpstream.once("listening", resolve));

    const routedUpstream = http.createServer((request, response) => {
      expect(request.method).toBe("GET");
      expect(request.url).toBe("/go/room-server/treasure?debug=1");
      expect(request.headers.host).toBe(
        `127.0.0.1:${(routedUpstream.address() as AddressInfo).port}`
      );
      expect(request.headers["x-rela-capture-session"]).toBeUndefined();
      expect(request.headers["x-rela-original-host"]).toBeUndefined();

      response.statusCode = 200;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ ok: true, from: "live-service" }));
    });
    routedUpstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => routedUpstream.once("listening", resolve));

    try {
      const fallbackAddress = fallbackUpstream.address() as AddressInfo;
      const routedAddress = routedUpstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${fallbackAddress.port}`,
        relayHostOverrides: {
          "go-rela.me": `http://127.0.0.1:${routedAddress.port}`
        }
      });

      const response = await request(app)
        .get("/relay/rela/go/room-server/treasure?debug=1")
        .set("host", "anyproxy.cpolar.top")
        .set("X-Rela-Original-Host", "go-rela.me")
        .set("X-Rela-Capture-Session", "cap_abcdefghijklmnopqrstuvwxyz")
        .expect(200);

      expect(response.body).toEqual({ ok: true, from: "live-service" });

      const [flow] = store.listFlows({});
      expect(flow).toMatchObject({
        method: "GET",
        scheme: "http",
        host: "127.0.0.1",
        port: routedAddress.port,
        path: "/go/room-server/treasure?debug=1",
        statusCode: 200
      });
    } finally {
      await Promise.all([closeServer(fallbackUpstream), closeServer(routedUpstream)]);
    }
  });

  it("does not route relay requests by the standard Host header", async () => {
    const fallbackUpstream = http.createServer((request, response) => {
      expect(request.url).toBe("/v1/me");
      expect(request.headers.host).toBe(
        `127.0.0.1:${(fallbackUpstream.address() as AddressInfo).port}`
      );

      response.statusCode = 200;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ ok: true, from: "fallback" }));
    });
    fallbackUpstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => fallbackUpstream.once("listening", resolve));

    const routedUpstream = http.createServer((_request, response) => {
      response.statusCode = 200;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ ok: true, from: "host-header" }));
    });
    routedUpstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => routedUpstream.once("listening", resolve));

    try {
      const fallbackAddress = fallbackUpstream.address() as AddressInfo;
      const routedAddress = routedUpstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${fallbackAddress.port}`,
        relayHostOverrides: {
          "go-rela.me": `http://127.0.0.1:${routedAddress.port}`
        }
      });

      const response = await request(app)
        .get("/relay/rela/v1/me")
        .set("host", "go-rela.me")
        .expect(200);

      expect(response.body).toEqual({ ok: true, from: "fallback" });

      const [flow] = store.listFlows({});
      expect(flow).toMatchObject({
        host: "127.0.0.1",
        port: fallbackAddress.port,
        path: "/v1/me"
      });
    } finally {
      await Promise.all([closeServer(fallbackUpstream), closeServer(routedUpstream)]);
    }
  });

  it("ignores non-Rela X-Rela-Original-Host values for relay routing", async () => {
    const upstream = http.createServer((request, response) => {
      expect(request.url).toBe("/v1/me");
      expect(request.headers.host).toBe(`127.0.0.1:${(upstream.address() as AddressInfo).port}`);

      response.statusCode = 200;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ ok: true }));
    });
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));

    try {
      const upstreamAddress = upstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`
      });

      await request(app)
        .get("/relay/rela/v1/me")
        .set("host", "anyproxy.cpolar.top")
        .set("X-Rela-Original-Host", "metadata.google.internal")
        .expect(200);

      const [flow] = store.listFlows({});
      expect(flow).toMatchObject({
        host: "127.0.0.1",
        port: upstreamAddress.port,
        path: "/v1/me"
      });
    } finally {
      await closeServer(upstream);
    }
  });

  it("shows only relay flows bound to the current dashboard session", async () => {
    const upstream = http.createServer((request, response) => {
      expect(request.headers["x-rela-capture-session"]).toBeUndefined();
      response.statusCode = 200;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ ok: true, url: request.url }));
    });
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));

    try {
      const upstreamAddress = upstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`
      });
      const firstBrowser = request.agent(app);
      const secondBrowser = request.agent(app);
      const firstSession = (await firstBrowser.get("/api/status").expect(200)).body.session.id;
      const secondSession = (await secondBrowser.get("/api/status").expect(200)).body.session.id;

      await request(app)
        .get("/relay/rela/v1/first")
        .set("X-Rela-Capture-Session", firstSession)
        .expect(200);
      await request(app)
        .get("/relay/rela/v1/second")
        .set("X-Rela-Capture-Session", secondSession)
        .expect(200);
      await request(app).get("/relay/rela/v1/unbound").expect(200);

      const firstFlows = await firstBrowser.get("/api/flows").expect(200);
      const secondFlows = await secondBrowser.get("/api/flows").expect(200);
      expect(firstFlows.body.flows.map((flow: { path: string }) => flow.path)).toEqual([
        "/v1/first"
      ]);
      expect(secondFlows.body.flows.map((flow: { path: string }) => flow.path)).toEqual([
        "/v1/second"
      ]);

      const firstFlowId = firstFlows.body.flows[0].id;
      await secondBrowser.get(`/api/flows/${firstFlowId}`).expect(404);
      await firstBrowser.post("/api/flows/clear").expect(200);

      expect((await firstBrowser.get("/api/flows").expect(200)).body.flows).toHaveLength(0);
      expect((await secondBrowser.get("/api/flows").expect(200)).body.flows).toHaveLength(1);
    } finally {
      await closeServer(upstream);
    }
  });

  it("returns 502 and records relay failures", async () => {
    const upstream = http.createServer();
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));
    const upstreamAddress = upstream.address() as AddressInfo;
    await closeServer(upstream);

    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
      dashboardPort: 5177,
      relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`
    });

    await request(app).get("/relay/rela/v1/down").expect(502);

    const [flow] = store.listFlows({});
    expect(flow).toMatchObject({
      method: "GET",
      host: "127.0.0.1",
      port: upstreamAddress.port,
      path: "/v1/down",
      statusCode: 502
    });
    expect(flow.error).toContain("Relay request failed");
  });

  it("omits the dashboard port from public DNS advertised relay URLs", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const browser = request.agent(
      createApp({
        store,
        ruleStore,
        lanAddresses: [{ interfaceName: "eth0", address: "172.18.0.2" }],
        advertiseHost: "anyproxy.cpolar.top",
        dashboardHost: "0.0.0.0",
        dashboardPort: 5177
      })
    );

    const status = await browser.get("/api/status").expect(200);
    expect(status.body.dashboard.host).toBe("anyproxy.cpolar.top");
    expect(status.body.relay.rela.baseUrl).toBe("http://anyproxy.cpolar.top/relay/rela");
    expect(status.body.session.qrPayload.relayBaseUrl).toBe(
      "http://anyproxy.cpolar.top/relay/rela"
    );
  });

  it("preserves an explicit advertised port for cloud-facing relay URLs", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [{ interfaceName: "eth0", address: "172.18.0.2" }],
      advertiseHost: "capture.example.com:5177",
      dashboardHost: "0.0.0.0",
      dashboardPort: 5177
    });

    const status = await request(app).get("/api/status").expect(200);
    expect(status.body.dashboard.host).toBe("capture.example.com:5177");
    expect(status.body.relay.rela.baseUrl).toBe(
      "http://capture.example.com:5177/relay/rela"
    );
  });

  it("prefers concrete configured hosts in status", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
      dashboardHost: "127.0.0.1",
      dashboardPort: 5177
    });

    const response = await request(app).get("/api/status").expect(200);
    expect(response.body.dashboard.host).toBe("127.0.0.1");
    expect(response.body.relay.rela.baseUrl).toBe("http://127.0.0.1:5177/relay/rela");
  });

  it("lists, filters, clears, pauses, resumes, and exports flows", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "flow-1",
        host: "api.example.com",
        path: "/v1/me",
        statusCode: 200
      })
    });
    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "flow-2",
        host: "api.example.com",
        path: "/v1/profile",
        statusCode: 200
      })
    });

    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });

    const pathFiltered = await request(app).get("/api/flows?path=/v1/me").expect(200);
    expect(pathFiltered.body.flows.map((flow: { id: string }) => flow.id)).toEqual(["flow-1"]);
    expect((await request(app).get("/api/flows/flow-1").expect(200)).body.flow.host).toBe(
      "api.example.com"
    );
    const exported = await request(app).get("/api/export?path=profile").expect(200);
    expect(exported.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(exported.text).flows.map((flow: { id: string }) => flow.id)).toEqual([
      "flow-2"
    ]);

    await request(app).post("/api/capture/pause").expect(200);
    expect(store.isPaused()).toBe(true);
    await request(app).post("/api/capture/resume").expect(200);
    expect(store.isPaused()).toBe(false);
    await request(app).post("/api/flows/clear").expect(200);
    expect(store.size()).toBe(0);
  });

  it("ignores invalid protocol and statusClass query values", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "flow-1",
        protocol: "https",
        host: "api.example.com",
        statusCode: 200
      })
    });
    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "flow-2",
        protocol: "http",
        scheme: "http",
        host: "cdn.example.com",
        path: "/assets/app.js",
        port: 80,
        statusCode: 404
      })
    });

    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });

    const invalidOnly = await request(app)
      .get("/api/flows?protocol=ftp&statusClass=9xx")
      .expect(200);
    expect(invalidOnly.body.flows).toHaveLength(2);

    const withValidPath = await request(app)
      .get("/api/flows?protocol=ftp&statusClass=9xx&path=/v1/me")
      .expect(200);
    expect(withValidPath.body.flows.map((flow: { id: string }) => flow.id)).toEqual(["flow-1"]);
  });

  it("aggregates session-scoped traffic insights from retained flows", async () => {
    const store = new FlowStore({ maxFlows: 20, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const now = Date.now();
    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "flow-ok",
        path: "/accounts/99/cards?debug=1",
        statusCode: 200,
        durationMs: 80,
        startedAtEpochMs: now - 60_000,
        projectId: "rela"
      })
    });
    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "flow-err",
        path: "/accounts/12/cards",
        statusCode: 500,
        durationMs: 180,
        startedAtEpochMs: now - 30_000,
        projectId: "rela"
      })
    });
    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "flow-other-project",
        path: "/demo/ping",
        statusCode: 200,
        durationMs: 20,
        startedAtEpochMs: now - 10_000,
        projectId: "demo"
      })
    });

    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });
    const browser = request.agent(app);

    const all = await browser.get("/api/insights?window=1h").expect(200);
    expect(all.body.window).toBe("1h");
    expect(all.body.flowCount).toBe(3);
    expect(all.body.systemHealth.totalRequests.value).toBe(3);
    expect(all.body.systemHealth.errors.value).toBe(1);
    expect(all.body.endpointHealth.mostErrors[0]).toMatchObject({
      method: "GET",
      path: "/accounts/{id}/cards",
      errorCount: 1
    });

    expect(all.body.collectionHealth.totalRuns.value).toBe(3);
    expect(all.body.collectionHealth.passRate.value).toBeCloseTo((2 / 3) * 100);
    expect(all.body.errors.recentSamples[0]).toMatchObject({
      id: "flow-err",
      statusCode: 500,
      path: "/accounts/12/cards"
    });
    expect(all.body.latency.slowest[0].path).toBe("/accounts/{id}/cards");

    const projectScoped = await browser.get("/api/insights?window=1h&projectId=rela").expect(200);
    expect(projectScoped.body.flowCount).toBe(2);
    expect(projectScoped.body.retainedCount).toBe(2);

    const invalidWindow = await browser.get("/api/insights?window=week").expect(200);
    expect(invalidWindow.body.window).toBe("1h");
  });

  it("keeps insights scoped to the dashboard capture session", async () => {
    const store = new FlowStore({ maxFlows: 20, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });
    const firstBrowser = request.agent(app);
    const secondBrowser = request.agent(app);
    const firstSession = (await firstBrowser.get("/api/status").expect(200)).body.session.id as string;
    const secondSession = (await secondBrowser.get("/api/status").expect(200)).body.session
      .id as string;
    const now = Date.now();

    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "owned",
        captureSessionId: firstSession,
        path: "/v1/first",
        statusCode: 500,
        durationMs: 90,
        startedAtEpochMs: now - 5_000
      })
    });
    store.ingest({
      eventType: "response",
      flow: createRawFlow({
        id: "other",
        captureSessionId: secondSession,
        path: "/v1/second",
        statusCode: 200,
        durationMs: 40,
        startedAtEpochMs: now - 4_000
      })
    });

    const firstInsights = await firstBrowser.get("/api/insights?window=all").expect(200);
    const secondInsights = await secondBrowser.get("/api/insights?window=all").expect(200);

    expect(firstInsights.body.flowCount).toBe(1);
    expect(firstInsights.body.systemHealth.errors.value).toBe(1);
    expect(firstInsights.body.endpointHealth.busiest[0].path).toBe("/v1/first");
    expect(secondInsights.body.flowCount).toBe(1);
    expect(secondInsights.body.systemHealth.errors.value).toBe(0);
    expect(secondInsights.body.endpointHealth.busiest[0].path).toBe("/v1/second");
  });

  it("returns 404 for missing flows", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });

    await request(app).get("/api/flows/missing-flow").expect(404);
  });

  it("emits a clear event to SSE clients when flows are cleared", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });

    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));

    try {
      const address = server.address() as AddressInfo;
      const cookie = await dashboardCookie(server);
      const sseResponse = await fetch(`http://127.0.0.1:${address.port}/api/events`, {
        headers: { cookie }
      });
      expect(sseResponse.status).toBe(200);
      expect(sseResponse.body).not.toBeNull();

      const reader = sseResponse.body!.getReader();
      const clearEvent = withTimeout(readUntil(reader, '"type":"clear"'), 1000);

      await request(server).post("/api/flows/clear").set("Cookie", cookie).expect(200);

      const body = await clearEvent;
      expect(body).toContain('data: {"type":"clear"}');
      await reader.cancel();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });
    }
  });

  it("exports a compatibility broadcastFlow for createApp SSE clients", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const address = server.address() as AddressInfo;
      const sseResponse = await fetch(`http://127.0.0.1:${address.port}/api/events`);
      expect(sseResponse.body).not.toBeNull();

      reader = sseResponse.body!.getReader();
      const flowEvent = withTimeout(readUntil(reader, '"type":"flow"'), 1000);

      broadcastFlow(createCapturedFlow({ id: "compat-flow" }));

      const body = await flowEvent;
      expect(body).toContain('"type":"flow"');
      expect(body).toContain('"id":"compat-flow"');
    } finally {
      await reader?.cancel();
      await closeServer(server);
    }
  });

  it("keeps SSE clients isolated per app instance", async () => {
    const first = createCaptureApp({
      store: new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 }),
      ruleStore: new RuleStore(),
      lanAddresses: [],
      dashboardPort: 5177
    });
    const second = createCaptureApp({
      store: new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 }),
      ruleStore: new RuleStore(),
      lanAddresses: [],
      dashboardPort: 5178
    });
    const firstServer = first.app.listen(0);
    const secondServer = second.app.listen(0);
    await Promise.all([
      new Promise<void>((resolve) => firstServer.once("listening", resolve)),
      new Promise<void>((resolve) => secondServer.once("listening", resolve))
    ]);

    let firstReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let secondReader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const firstAddress = firstServer.address() as AddressInfo;
      const secondAddress = secondServer.address() as AddressInfo;
      const firstCookie = await dashboardCookie(firstServer);
      const secondCookie = await dashboardCookie(secondServer);
      const firstResponse = await fetch(`http://127.0.0.1:${firstAddress.port}/api/events`, {
        headers: { cookie: firstCookie }
      });
      const secondResponse = await fetch(`http://127.0.0.1:${secondAddress.port}/api/events`, {
        headers: { cookie: secondCookie }
      });
      expect(firstResponse.body).not.toBeNull();
      expect(secondResponse.body).not.toBeNull();

      firstReader = firstResponse.body!.getReader();
      secondReader = secondResponse.body!.getReader();

      const firstClear = withTimeout(readUntil(firstReader, '"type":"clear"'), 1000);
      const secondClear = readUntil(secondReader, '"type":"clear"');

      await request(firstServer).post("/api/flows/clear").set("Cookie", firstCookie).expect(200);

      expect(await firstClear).toContain('data: {"type":"clear"}');
      await expect(withTimeout(secondClear, 100)).rejects.toThrow("Timed out");
    } finally {
      await Promise.all([firstReader?.cancel(), secondReader?.cancel()]);
      first.closeEvents();
      second.closeEvents();
      await Promise.all([closeServer(firstServer), closeServer(secondServer)]);
    }
  });

  it("removes failed SSE clients without surfacing broadcast errors", () => {
    const hub = createEventHub();
    const client = createFakeSseClient({
      write: () => {
        throw new Error("socket closed");
      }
    });

    hub.add(client);

    expect(() => hub.broadcastClear()).not.toThrow();
    expect(() => hub.broadcastClear()).not.toThrow();
    expect(client.write).toHaveBeenCalledTimes(1);
  });
});

describe("startRelaCapture", () => {
  it("starts the dashboard relay service without a capture proxy", async () => {
    const { startRelaCapture } = await importIndexForTest();
    const server = createFakeServer();
    const logger = createLogger();
    const runtime = startRelaCapture({
      config: createRuntimeConfig(),
      createServer: () => server as unknown as http.Server,
      lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
      logger,
      registerSignals: false
    });

    expect(server.listen).toHaveBeenCalledWith(5177, "127.0.0.1", expect.any(Function));
    emitListenCallback(server);
    expect(logger.log).toHaveBeenCalledWith("Rela Capture dashboard: http://127.0.0.1:5177");
    expect(logger.log).toHaveBeenCalledWith(
      "Rela App relay: http://127.0.0.1:5177/relay/rela -> https://api.rela.me"
    );
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("Phone proxy"));
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("mitmproxy"));

    runtime.close();
  });

  it("sets the exit code when the dashboard server fails to listen", async () => {
    const { startRelaCapture } = await importIndexForTest();
    const server = createFakeServer();
    const setExitCode = vi.fn();
    const logger = createLogger();
    const runtime = startRelaCapture({
      config: createRuntimeConfig(),
      createServer: () => server as unknown as http.Server,
      lanAddresses: [{ interfaceName: "en0", address: "192.168.1.10" }],
      logger,
      registerSignals: false,
      setExitCode
    });

    server.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" }));

    expect(logger.error).toHaveBeenCalledWith(
      "Dashboard port 5177 is already in use. Set RELA_CAPTURE_DASHBOARD_PORT to use another port."
    );
    expect(setExitCode).toHaveBeenCalledWith(1);

    runtime.close();
  });
});

function createRawFlow(overrides: Partial<RawCapturedFlow> = {}): RawCapturedFlow {
  return {
    id: "flow-1",
    clientIp: "192.168.1.20",
    startedAtEpochMs: 1781337600000,
    durationMs: 10,
    protocol: "https",
    method: "GET",
    scheme: "https",
    host: "api.example.com",
    port: 443,
    path: "/v1/me",
    statusCode: 200,
    requestHeaders: [],
    responseHeaders: [],
    isTlsIntercepted: true,
    ...overrides
  };
}

function createCapturedFlow(overrides: Partial<RawCapturedFlow> = {}): CapturedFlow {
  const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
  const flow = store.ingest({ eventType: "response", flow: createRawFlow(overrides) });
  if (!flow) {
    throw new Error("Failed to create captured flow");
  }

  return flow;
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  expected: string
): Promise<string> {
  const decoder = new TextDecoder();
  let body = "";

  while (!body.includes(expected)) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    body += decoder.decode(value, { stream: true });
  }

  body += decoder.decode();
  return body;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function createFakeSseClient(options: { write?: () => void } = {}) {
  const client = new EventEmitter() as EventEmitter & {
    destroyed: boolean;
    writableEnded: boolean;
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  };
  client.destroyed = false;
  client.writableEnded = false;
  client.write = vi.fn(options.write ?? (() => undefined));
  client.end = vi.fn(() => {
    client.writableEnded = true;
    client.emit("close");
  });
  return client;
}

type FakeServer = EventEmitter & {
  close: ReturnType<typeof vi.fn>;
  listen: ReturnType<typeof vi.fn>;
};

function createFakeServer(): FakeServer {
  const server = new EventEmitter() as FakeServer;
  server.listen = vi.fn(() => server);
  server.close = vi.fn((callback?: (error?: Error) => void) => {
    callback?.();
    return server;
  });
  return server;
}

function emitListenCallback(server: FakeServer): void {
  const callback = server.listen.mock.calls[0]?.[2] as (() => void) | undefined;
  callback?.();
}

async function importIndexForTest(): Promise<{
  startRelaCapture: (options: Record<string, unknown>) => { close: () => void };
}> {
  vi.resetModules();
  const importTimeServer = createFakeServer();

  vi.doMock("node:http", () => ({
    default: { createServer: vi.fn(() => importTimeServer) },
    createServer: vi.fn(() => importTimeServer)
  }));
  vi.doMock("../config.js", () => ({ loadConfig: () => createRuntimeConfig() }));
  vi.doMock("../lan.js", () => ({
    getLanAddresses: () => [{ interfaceName: "en0", address: "192.168.1.10" }]
  }));

  return (await import("../index.js")) as {
    startRelaCapture: (options: Record<string, unknown>) => { close: () => void };
  };
}

function createRuntimeConfig() {
  return {
    dashboardHost: "127.0.0.1",
    dashboardPort: 5177,
    maxFlows: 10,
    bodyPreviewBytes: 1024,
    flowTtlMs: 600_000,
    relayTargetOrigin: "https://api.rela.me"
  };
}

function createLogger() {
  return {
    log: vi.fn(),
    error: vi.fn()
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

async function dashboardCookie(server: Server): Promise<string> {
  const response = await request(server).get("/api/status").expect(200);
  return setCookieHeaders(response)
    .map((cookie: string) => cookie.split(";")[0])
    .join("; ");
}

function setCookieHeaders(response: { headers: Record<string, string | string[] | undefined> }) {
  const value = response.headers["set-cookie"];
  if (Array.isArray(value)) {
    return value;
  }

  return value ? [value] : [];
}

describe("Request Rules", () => {
  it("lists, creates, updates, and deletes rules", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });

    const emptyList = await request(app).get("/api/rules").expect(200);
    expect(emptyList.body.rules).toHaveLength(0);

    const created = await request(app)
      .post("/api/rules")
      .send({
        name: "Test Rule",
        enabled: true,
        match: {
          method: "GET",
          pathMatch: "/v1/me",
          pathMatchType: "prefix"
        },
        actions: {
          delayMs: 1000,
          mockMode: false
        }
      })
      .expect(201);

    expect(created.body.rule).toMatchObject({
      name: "Test Rule",
      enabled: true,
      match: {
        method: "GET",
        pathMatch: "/v1/me",
        pathMatchType: "prefix"
      },
      actions: {
        delayMs: 1000,
        mockMode: false
      }
    });

    const list = await request(app).get("/api/rules").expect(200);
    expect(list.body.rules).toHaveLength(1);

    const updated = await request(app)
      .patch(`/api/rules/${created.body.rule.id}`)
      .send({ name: "Updated Rule", enabled: false })
      .expect(200);

    expect(updated.body.rule.name).toBe("Updated Rule");
    expect(updated.body.rule.enabled).toBe(false);

    await request(app).delete(`/api/rules/${created.body.rule.id}`).expect(200);

    const emptyAgain = await request(app).get("/api/rules").expect(200);
    expect(emptyAgain.body.rules).toHaveLength(0);
  });

  it("returns 404 when updating or deleting non-existent rule", async () => {
    const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
    const ruleStore = new RuleStore();
    const app = createApp({
      store,
      ruleStore,
      lanAddresses: [],
      dashboardPort: 5177
    });

    await request(app).patch("/api/rules/nonexistent").send({ name: "No" }).expect(404);
    await request(app).delete("/api/rules/nonexistent").expect(404);
  });

  it("applies delay rule to relay requests", async () => {
    const upstream = http.createServer((_request, response) => {
      response.statusCode = 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true }));
    });
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));

    try {
      const upstreamAddress = upstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      ruleStore.create({
        name: "Delay Rule",
        enabled: true,
        match: {
          method: "GET",
          pathMatch: "/v1/me",
          pathMatchType: "prefix"
        },
        actions: {
          delayMs: 500,
          mockMode: false
        }
      });

      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`
      });

      const start = Date.now();
      await request(app).get("/relay/rela/v1/me").expect(200);
      const elapsed = Date.now() - start;

      expect(elapsed).toBeGreaterThanOrEqual(490);

      const [flow] = store.listFlows({});
      expect(flow.appliedRule).toMatchObject({
        ruleName: "Delay Rule",
        delayed: true,
        delayMs: 500,
        rewritten: false,
        mocked: false
      });
    } finally {
      await closeServer(upstream);
    }
  }, 10000);

  it("applies mock mode rule without calling upstream", async () => {
    let upstreamCalled = false;
    const upstream = http.createServer((_request, _response) => {
      upstreamCalled = true;
    });
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));

    try {
      const upstreamAddress = upstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      ruleStore.create({
        name: "Mock Rule",
        enabled: true,
        match: {
          pathMatch: "/v1/mock",
          pathMatchType: "prefix"
        },
        actions: {
          delayMs: 0,
          mockMode: true,
          mockStatusCode: 201,
          mockBody: JSON.stringify({ mocked: true })
        }
      });

      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`
      });

      const response = await request(app).get("/relay/rela/v1/mock").expect(201);

      expect(response.body).toEqual({ mocked: true });
      expect(upstreamCalled).toBe(false);

      const [flow] = store.listFlows({});
      expect(flow.appliedRule).toMatchObject({
        ruleName: "Mock Rule",
        mocked: true
      });
      expect(flow.statusCode).toBe(201);
    } finally {
      await closeServer(upstream);
    }
  });

  it("applies response rewrite rule", async () => {
    const upstream = http.createServer((_request, response) => {
      response.statusCode = 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ original: "value", keep: "this" }));
    });
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));

    try {
      const upstreamAddress = upstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      ruleStore.create({
        name: "Rewrite Rule",
        enabled: true,
        match: {
          pathMatch: "/v1/rewrite",
          pathMatchType: "prefix"
        },
        actions: {
          delayMs: 0,
          mockMode: false,
          rewriteStatusCode: 202,
          rewriteBody: { original: "rewritten", added: "field" }
        }
      });

      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`
      });

      const response = await request(app).get("/relay/rela/v1/rewrite").expect(202);

      expect(response.body).toEqual({ original: "rewritten", keep: "this", added: "field" });

      const [flow] = store.listFlows({});
      expect(flow.appliedRule).toMatchObject({
        ruleName: "Rewrite Rule",
        rewritten: true
      });
      expect(flow.statusCode).toBe(202);
    } finally {
      await closeServer(upstream);
    }
  });

  it("does not apply disabled rules", async () => {
    const upstream = http.createServer((_request, response) => {
      response.statusCode = 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true }));
    });
    upstream.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => upstream.once("listening", resolve));

    try {
      const upstreamAddress = upstream.address() as AddressInfo;
      const store = new FlowStore({ maxFlows: 10, bodyPreviewBytes: 1024 });
      const ruleStore = new RuleStore();
      ruleStore.create({
        name: "Disabled Rule",
        enabled: false,
        match: {
          pathMatchType: "prefix"
        },
        actions: {
          delayMs: 1000,
          mockMode: false
        }
      });

      const app = createApp({
        store,
        ruleStore,
        lanAddresses: [],
        dashboardPort: 5177,
        relayTargetOrigin: `http://127.0.0.1:${upstreamAddress.port}`
      });

      await request(app).get("/relay/rela/v1/any").expect(200);

      const [flow] = store.listFlows({});
      expect(flow.appliedRule).toBeUndefined();
    } finally {
      await closeServer(upstream);
    }
  });
});
