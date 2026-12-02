import { describe, expect, it, beforeEach } from "vitest";
import { handleRequest } from "../../workers/app";
import type { Env } from "../../workers/env";
import type { Vehicle } from "../../lib/types";
import { SqliteD1 } from "../helpers/sqlite-d1";

function setup() {
  const db = new SqliteD1();
  const env: Env = {
    DB: db,
    APP_ORIGIN: "http://localhost:5173",
    CANONICAL_HOST: "www.ycautousa.com",
    ADMIN_EMAILS: "admin@example.com",
    DEV_ADMIN_EMAIL: "admin@example.com",
    TURNSTILE_SECRET_KEY: "test-secret",
    IP_HASH_SALT: "test-salt",
    EMAIL_FROM: "leads@example.com",
    EMAIL_TO: "sophie@youxuancars.com",
  };
  return { db, env };
}

const adminHeaders = {
  "CF-Access-Authenticated-User-Email": "admin@example.com",
  Origin: "http://localhost:5173",
  "Content-Type": "application/json",
};

describe("Worker API integration", () => {
  let env: Env;
  beforeEach(() => {
    ({ env } = setup());
  });

  it("creates inventory through the protected API and exposes it publicly", async () => {
    const create = await handleRequest(
      new Request("http://localhost:5173/api/admin/vehicles", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          title: "2022 Toyota RAV4 XLE",
          status: "available",
          featured: true,
          year: 2022,
          make: "Toyota",
          model: "RAV4",
          priceCents: 2699000,
          mileage: 28000,
          features: ["Backup camera"],
        }),
      }),
      env,
    );
    expect(create.status).toBe(201);
    const created = (await create.json()) as { id: string };
    const inventory = await handleRequest(
      new Request("http://localhost:5173/api/inventory"),
      env,
    );
    expect(inventory.status).toBe(200);
    expect(
      ((await inventory.json()) as { vehicles: Array<{ id: string }> })
        .vehicles[0].id,
    ).toBe(created.id);
    const denied = await handleRequest(
      new Request("http://localhost:5173/api/admin/dashboard"),
      { ...env, DEV_ADMIN_EMAIL: undefined },
    );
    expect(denied.status).toBe(401);
  });

  it("refreshes homepage makes and counts after inventory changes", async () => {
    const create = async (make: string, status = "available") => {
      const response = await handleRequest(
        new Request("http://localhost:5173/api/admin/vehicles", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            title: `2024 ${make} ${status} test`,
            make,
            status,
            featured: false,
            features: [],
          }),
        }),
        env,
      );
      expect(response.status).toBe(201);
      return ((await response.json()) as { id: string }).id;
    };
    const makes = async () => {
      const response = await handleRequest(
        new Request("http://localhost:5173/api/public/home"),
        env,
      );
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      return (
        (await response.json()) as {
          makes: Array<{ make: string; count: number }>;
        }
      ).makes;
    };
    const first = await create("Toyota");
    expect(await makes()).toEqual([{ make: "Toyota", count: 1 }]);
    const second = await create("TOYOTA");
    await env.DB.prepare("UPDATE vehicles SET make = ' Toyota ' WHERE id = ?")
      .bind(first)
      .run();
    await create("Volvo");
    for (const status of ["draft", "hidden", "pending", "sold"])
      await create("Excluded", status);
    expect(await makes()).toEqual([
      { make: "Toyota", count: 2 },
      { make: "Volvo", count: 1 },
    ]);
    const filtered = await handleRequest(
      new Request("http://localhost:5173/api/inventory?make=Toyota"),
      env,
    );
    expect(((await filtered.json()) as { total: number }).total).toBe(2);
    await env.DB.prepare("UPDATE vehicles SET status = 'sold' WHERE id = ?")
      .bind(first)
      .run();
    expect(await makes()).toEqual([
      { make: "TOYOTA", count: 1 },
      { make: "Volvo", count: 1 },
    ]);
    const removal = await handleRequest(
      new Request(`http://localhost:5173/api/admin/vehicles/${second}/delete`, {
        method: "POST",
        headers: adminHeaders,
      }),
      env,
    );
    expect(removal.status).toBe(200);
    expect(await makes()).toEqual([{ make: "Volvo", count: 1 }]);
  });

  it("returns facets from available inventory only", async () => {
    for (const vehicle of [
      {
        title: "Available Toyota",
        status: "available",
        make: "Toyota",
        year: 2022,
      },
      { title: "Pending BMW", status: "pending", make: "BMW", year: 2021 },
      {
        title: "Available Honda",
        status: "available",
        make: "Honda",
        year: 2020,
      },
    ])
      await handleRequest(
        new Request("http://localhost:5173/api/admin/vehicles", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ ...vehicle, featured: false, features: [] }),
        }),
        env,
      );
    const response = await handleRequest(
      new Request("http://localhost:5173/api/inventory/facets"),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      makes: [
        { make: "Honda", count: 1 },
        { make: "Toyota", count: 1 },
      ],
      years: [2022, 2020],
    });
  });

  it("stores validated Trade/Sell details as structured lead data", async () => {
    const response = await handleRequest(
      new Request("http://localhost:5173/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          leadType: "trade_sell",
          name: "Wei Seller",
          vin: "1HGCM82633A004352",
          mileage: 52300,
          wechat: "wei-cars",
          preferredContact: "wechat",
          turnstileToken: "test-token",
        }),
      }),
      env,
      undefined,
      { turnstileImpl: async () => ({ success: true }) },
    );
    expect(response.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT lead_type,details_json FROM leads LIMIT 1",
    ).first<{ lead_type: string; details_json: string }>();
    expect(row?.lead_type).toBe("trade_sell");
    expect(JSON.parse(row?.details_json ?? "{}")).toEqual({
      vin: "1HGCM82633A004352",
      mileage: 52300,
      wechat: "wei-cars",
    });
  });

  it("soft deletes a vehicle from public and admin inventory", async () => {
    const create = await handleRequest(
      new Request("http://localhost:5173/api/admin/vehicles", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          title: "2026 Inventory Removal Test",
          status: "available",
          featured: false,
          make: "Toyota",
          model: "RAV4",
          features: [],
        }),
      }),
      env,
    );
    const id = ((await create.json()) as { id: string }).id;
    const remove = await handleRequest(
      new Request(`http://localhost:5173/api/admin/vehicles/${id}/delete`, {
        method: "POST",
        headers: adminHeaders,
      }),
      env,
    );
    expect(remove.status).toBe(200);

    const [adminVehicle, publicInventory, adminInventory] = await Promise.all([
      handleRequest(
        new Request(`http://localhost:5173/api/admin/vehicles/${id}`),
        env,
      ),
      handleRequest(new Request("http://localhost:5173/api/inventory"), env),
      handleRequest(
        new Request("http://localhost:5173/api/admin/vehicles"),
        env,
      ),
    ]);
    expect(adminVehicle.status).toBe(404);
    expect(
      ((await publicInventory.json()) as { vehicles: Vehicle[] }).vehicles,
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    expect(
      ((await adminInventory.json()) as { vehicles: Vehicle[] }).vehicles,
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ id })]));

    const recreate = await handleRequest(
      new Request("http://localhost:5173/api/admin/vehicles", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          title: "2026 Inventory Removal Test",
          status: "draft",
          featured: false,
          features: [],
        }),
      }),
      env,
    );
    expect(recreate.status).toBe(201);
  });

  it("archives sold vehicles privately, preserves their leads, and supports relisting", async () => {
    const create = await handleRequest(
      new Request("http://localhost:5173/api/admin/vehicles", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          title: "2020 Honda Civic",
          status: "available",
          featured: true,
          year: 2020,
          make: "Honda",
          model: "Civic",
          priceCents: 1899000,
          mileage: 45000,
          features: [],
        }),
      }),
      env,
    );
    const id = ((await create.json()) as { id: string }).id;
    const adminVehicle = await handleRequest(
      new Request(`http://localhost:5173/api/admin/vehicles/${id}`),
      env,
    );
    const slug = ((await adminVehicle.json()) as { vehicle: { slug: string } })
      .vehicle.slug;
    const lead = await handleRequest(
      new Request("http://localhost:5173/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Alex Buyer",
          email: "alex@example.com",
          phone: "718-555-0101",
          vehicleId: id,
          leadType: "contact",
          preferredContact: "email",
          message: "Hello",
          turnstileToken: "test-token",
        }),
      }),
      env,
      undefined,
      { turnstileImpl: async () => ({ success: true }) },
    );
    expect(lead.status).toBe(200);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM leads",
    ).first<{ count: number }>();
    expect(Number(count?.count ?? 0)).toBe(1);
    await handleRequest(
      new Request(`http://localhost:5173/api/admin/vehicles/${id}/status`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ status: "sold" }),
      }),
      env,
    );
    const publicVehicle = await handleRequest(
      new Request(`http://localhost:5173/api/vehicles/${slug}`),
      env,
    );
    expect(publicVehicle.status).toBe(404);
    const home = await handleRequest(
      new Request("http://localhost:5173/api/public/home"),
      env,
    );
    expect(await home.json()).toMatchObject({ featured: [], makes: [] });
    for (const path of [`/inventory/${slug}`, `/zh/inventory/${slug}`]) {
      const response = await handleRequest(
        new Request(`http://localhost:5173${path}`),
        env,
      );
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("2020 Honda Civic");
    }
    for (const query of ["", "?make=Honda", "?status=sold"]) {
      const inventory = await handleRequest(
        new Request(`http://localhost:5173/api/inventory${query}`),
        env,
      );
      expect(await inventory.json()).toMatchObject({ vehicles: [], total: 0 });
    }
    const archive = await handleRequest(
      new Request("http://localhost:5173/api/admin/vehicles?status=sold"),
      env,
    );
    expect(await archive.json()).toMatchObject({
      total: 1,
      vehicles: [{ id, slug, status: "sold", title: "2020 Honda Civic" }],
    });
    const archivedDetail = await handleRequest(
      new Request(`http://localhost:5173/api/admin/vehicles/${id}`),
      env,
    );
    expect(archivedDetail.status).toBe(200);
    expect(await archivedDetail.json()).toMatchObject({
      vehicle: { id, status: "sold", priceCents: 1899000, mileage: 45000 },
    });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM leads WHERE vehicle_id=?",
      )
        .bind(id)
        .first(),
    ).toEqual({ count: 1 });
    const relisted = await handleRequest(
      new Request(`http://localhost:5173/api/admin/vehicles/${id}/status`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ status: "available" }),
      }),
      env,
    );
    expect(relisted.status).toBe(200);
    const restored = await handleRequest(
      new Request(`http://localhost:5173/api/vehicles/${slug}`),
      env,
    );
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({
      vehicle: { id, status: "available" },
    });
  });

  it("uses injected NHTSA response and caches the normalized result", async () => {
    const response = await handleRequest(
      new Request("http://localhost:5173/api/admin/vin/decode", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ vin: "1HGCM82633A004352" }),
      }),
      env,
      undefined,
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              Results: [{ ModelYear: "2022", Make: "Honda", Model: "Civic" }],
            }),
            { status: 200 },
          ),
      },
    );
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { decoded: { make: string } }).decoded.make,
    ).toBe("Honda");
    const second = await handleRequest(
      new Request("http://localhost:5173/api/admin/vin/decode", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ vin: "1HGCM82633A004352" }),
      }),
      env,
      undefined,
      {
        fetchImpl: async () => new Response("should not call", { status: 500 }),
      },
    );
    expect(((await second.json()) as { fromCache: boolean }).fromCache).toBe(
      true,
    );
  });

  it("protects the admin document and rejects cross-origin mutations", async () => {
    const denied = await handleRequest(
      new Request("http://localhost:5173/admin"),
      { ...env, DEV_ADMIN_EMAIL: undefined },
    );
    expect(denied.status).toBe(401);
    const rejected = await handleRequest(
      new Request("http://localhost:5173/api/admin/vehicles", {
        method: "POST",
        headers: { ...adminHeaders, Origin: "https://attacker.example" },
        body: JSON.stringify({
          title: "Injected",
          status: "draft",
          featured: false,
          features: [],
        }),
      }),
      env,
    );
    expect(rejected.status).toBe(403);
  });

  it("keeps a lead when optional email delivery fails", async () => {
    const pending: Promise<unknown>[] = [];
    const failingEnv: Env = {
      ...env,
      EMAIL: {
        send: async () => {
          throw new Error("mail offline");
        },
      },
    };
    const response = await handleRequest(
      new Request("http://localhost:5173/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Jamie Driver",
          email: "jamie@example.com",
          leadType: "contact",
          preferredContact: "email",
          message: "Please call me",
          turnstileToken: "local-form-token",
        }),
      }),
      failingEnv,
      { waitUntil: (task: Promise<unknown>) => pending.push(task) },
      { turnstileImpl: async () => ({ success: true }) },
    );
    expect(response.status).toBe(200);
    await Promise.all(pending);
    const row = await env.DB.prepare(
      "SELECT email_status AS emailStatus FROM leads ORDER BY created_at DESC LIMIT 1",
    ).first<{ emailStatus: string }>();
    expect(row?.emailStatus).toBe("unknown");
  });

  it("accepts Cloudflare's dummy hostname only with the official test site key", async () => {
    const previewEnv: Env = {
      ...env,
      APP_ORIGIN: "https://yc-auto-web.example.workers.dev",
      CANONICAL_HOST: "yc-auto-web.example.workers.dev",
      TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
    };
    const response = await handleRequest(
      new Request("https://yc-auto-web.example.workers.dev/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Preview Buyer",
          email: "preview@example.com",
          leadType: "contact",
          preferredContact: "email",
          turnstileToken: "dummy-token",
        }),
      }),
      previewEnv,
      undefined,
      {
        turnstileImpl: async () => ({
          success: true,
          hostname: "dummy_key",
        }),
      },
    );
    expect(response.status).toBe(200);
  });

  it("serves an https canonical hostname without redirecting to itself", async () => {
    const productionEnv: Env = {
      ...env,
      APP_ORIGIN: "https://yc-auto-web.okjusthere.workers.dev",
      CANONICAL_HOST: "yc-auto-web.okjusthere.workers.dev",
    };
    const response = await handleRequest(
      new Request("https://yc-auto-web.okjusthere.workers.dev/sitemap.xml"),
      productionEnv,
    );
    expect(response.status).toBe(200);
  });

  it("redirects retired story URLs to the merged Contact page and removes them from the sitemap", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const prefix of ["", "/zh"]) {
        for (const suffix of ["", "/"]) {
          const response = await handleRequest(
            new Request(
              `http://localhost:5173${prefix}/about${suffix}?source=old`,
              { method },
            ),
            env,
          );
          expect(response.status).toBe(301);
          expect(response.headers.get("location")).toBe(
            `http://localhost:5173${prefix}/contact?source=old#our-story`,
          );
        }
      }
    }
    const response = await handleRequest(
      new Request("http://localhost:5173/sitemap.xml"),
      env,
    );
    const xml = await response.text();
    expect(xml).not.toContain("/about");
    expect(xml).toContain("/zh/contact");
  });

  it("decorates Chinese public pages with localized SEO and alternates", async () => {
    const response = await handleRequest(
      new Request("http://localhost:5173/zh/contact"),
      env,
    );
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('<html lang="zh-CN"');
    expect(html).toContain("<title>联系我们｜YC Auto USA</title>");
    expect(html).toContain('hreflang="en"');
    expect(html).toContain('hreflang="zh-CN"');
  });

  it("redirects a non-canonical hostname to the configured origin", async () => {
    const productionEnv: Env = {
      ...env,
      APP_ORIGIN: "https://www.ycautousa.com",
      CANONICAL_HOST: "www.ycautousa.com",
    };
    const response = await handleRequest(
      new Request("https://ycautousa.com/inventory?make=Toyota"),
      productionEnv,
    );
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe(
      "https://www.ycautousa.com/inventory?make=Toyota",
    );
  });

  it("excludes archived sold records and drafts from both language sitemaps", async () => {
    const create = async (title: string, status: string) => {
      const response = await handleRequest(
        new Request("http://localhost:5173/api/admin/vehicles", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            title,
            status,
            featured: false,
            priceCents: 100000,
            mileage: 1000,
            features: [],
          }),
        }),
        env,
      );
      return ((await response.json()) as { id: string }).id;
    };
    const soldId = await create("Sold Sitemap Vehicle", "available");
    await handleRequest(
      new Request(`http://localhost:5173/api/admin/vehicles/${soldId}/status`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ status: "sold" }),
      }),
      env,
    );
    const draftId = await create("Draft Private Vehicle", "draft");
    const pendingId = await create("Pending Public Vehicle", "pending");
    const sold = await env.DB.prepare("SELECT slug FROM vehicles WHERE id=?")
      .bind(soldId)
      .first<{ slug: string }>();
    const draft = await env.DB.prepare("SELECT slug FROM vehicles WHERE id=?")
      .bind(draftId)
      .first<{ slug: string }>();
    const pending = await env.DB.prepare("SELECT slug FROM vehicles WHERE id=?")
      .bind(pendingId)
      .first<{ slug: string }>();
    const sitemap = await handleRequest(
      new Request("http://localhost:5173/sitemap.xml"),
      env,
    );
    const xml = await sitemap.text();
    expect(xml).not.toContain(`/inventory/${sold?.slug}`);
    expect(xml).not.toContain(`/zh/inventory/${sold?.slug}`);
    expect(xml).toContain(`/inventory/${pending?.slug}`);
    expect(xml).toContain(`/zh/inventory/${pending?.slug}`);
    expect(xml).toContain("/trade-sell");
    expect(xml).toContain("/zh/trade-sell");
    expect(xml).toContain('hreflang="zh-CN"');
    expect(xml).not.toContain(`/inventory/${draft?.slug}`);
  });
});
